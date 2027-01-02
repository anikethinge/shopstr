import { useState, useContext, useEffect } from "react";
import {
  Button,
  Modal,
  ModalContent,
  ModalHeader,
  ModalBody,
  Input,
  useDisclosure,
} from "@heroui/react";
import { BoltIcon } from "@heroicons/react/24/outline";
import { getSatoshiValue, LightningAddress } from "@getalby/lightning-tools";
import { NostrWebLNProvider } from "@getalby/sdk";
import {
  NostrContext,
  NWCContext,
  SignerContext,
} from "@/components/utility-components/nostr-context-provider";
import { getStoredRelays } from "@/utils/nostr/nostr-helper-functions";
import {
  constructGiftWrappedEvent,
  constructMessageSeal,
  constructMessageGiftWrap,
  sendGiftWrappedMessageEvent,
} from "@/utils/nostr/gift-wrap";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { SHOPSTRBUTTONCLASSNAMES } from "@/utils/STATIC-VARIABLES";
import { ProductData } from "@/utils/parsers/product-parser-functions";
import { registerOrderParticipantsOnServer } from "@/utils/db/order-participants-client";
import {
  validateZapReceipt,
  validateSingleReceipt,
} from "@/utils/nostr/zap-validator";
import type { NostrManager } from "@/utils/nostr/nostr-manager";

type SellerZapContext = {
  lightningAddress: LightningAddress;
  zapRecipientPubkey: string;
};

const SELLER_ZAP_CONTEXT_TTL_MS = 5 * 60 * 1000;

const sellerZapContextCache = new Map<
  string,
  { promise: Promise<SellerZapContext>; expiresAt: number }
>();

export function clearSellerZapContextCache(): void {
  sellerZapContextCache.clear();
}

function getSellerZapContext(
  nostrManager: NostrManager,
  sellerPubkey: string
): Promise<SellerZapContext> {
  const now = Date.now();
  const cached = sellerZapContextCache.get(sellerPubkey);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const promise = resolveSellerZapContext(nostrManager, sellerPubkey);
  const entry = {
    promise,
    expiresAt: now + SELLER_ZAP_CONTEXT_TTL_MS,
  };
  sellerZapContextCache.set(sellerPubkey, entry);

  promise.catch(() => {
    if (sellerZapContextCache.get(sellerPubkey) === entry) {
      sellerZapContextCache.delete(sellerPubkey);
    }
  });

  return promise;
}

async function resolveSellerZapContext(
  nostrManager: NostrManager,
  sellerPubkey: string
): Promise<SellerZapContext> {
  const profileFilter = { kinds: [0], authors: [sellerPubkey] };
  const events = await nostrManager.fetch([profileFilter]);
  let lud16 = "";

  if (events.length > 0) {
    const kind0 = [...events].sort((a, b) => b.created_at - a.created_at)[0];
    if (kind0) {
      try {
        const content = JSON.parse(kind0.content || "{}");
        const candidate =
          typeof content.lud16 === "string" ? content.lud16.trim() : "";
        if (candidate.includes("@")) {
          lud16 = candidate;
        }
      } catch (e) {
        console.warn("Failed to parse seller profile", e);
      }
    }
  }

  if (!lud16) {
    throw new Error("Seller has not set up a Lightning Address (LUD16).");
  }

  const lightningAddress = new LightningAddress(lud16);
  await lightningAddress.fetch();

  if (!lightningAddress.nostrPubkey) {
    throw new Error("Seller Lightning Address does not support NIP-57 zaps.");
  }

  return {
    lightningAddress,
    zapRecipientPubkey: lightningAddress.nostrPubkey,
  };
}

import { storage, STORAGE_KEYS } from "@/utils/storage";

function isSatCurrency(currency?: string): boolean {
  const normalized = (currency || "sats").trim().toUpperCase();
  return (
    normalized === "SAT" || normalized === "SATS" || normalized === "SATOSHI"
  );
}

async function resolveZapsnagAmountSats(product: ProductData): Promise<number> {
  if (
    product.price === undefined ||
    !Number.isFinite(product.price) ||
    product.price <= 0
  ) {
    throw new Error("Could not determine a valid price. Cannot Zap.");
  }

  if (isSatCurrency(product.currency)) {
    return Math.ceil(product.price);
  }

  const currency = product.currency.trim().toUpperCase();
  const converted = await getSatoshiValue({
    amount: product.price,
    currency,
  });
  const sats = Math.ceil(Number(converted));
  if (!Number.isFinite(sats) || sats < 1) {
    throw new Error(`Could not convert ${product.price} ${currency} to sats.`);
  }
  return sats;
}

export default function ZapsnagButton({ product }: { product: ProductData }) {
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("");
  const [soldCount, setSoldCount] = useState(0);
  const [isCheckingInventory, setIsCheckingInventory] = useState(() =>
    Boolean(
      (product.quantity && product.quantity > 0) ||
      (product.price !== undefined &&
        Number.isFinite(product.price) &&
        product.price > 0 &&
        !isSatCurrency(product.currency))
    )
  );
  const [resolvedPriceSats, setResolvedPriceSats] = useState<number | null>(
    () =>
      product.price !== undefined &&
      Number.isFinite(product.price) &&
      product.price > 0 &&
      isSatCurrency(product.currency)
        ? Math.ceil(product.price)
        : null
  );
  const [priceConversionFailed, setPriceConversionFailed] = useState(false);

  const [shippingInfo, setShippingInfo] = useState({
    name: "",
    address: "",
    unit: "",
    city: "",
    state: "",
    zip: "",
    country: "",
  });

  const { nostr: nostrManager } = useContext(NostrContext);
  const {
    nwcString: unlockedNWCString,
    hasStoredConnection,
    ensureUnlocked,
  } = useContext(NWCContext);
  const { signer, isLoggedIn, pubkey: userPubkey } = useContext(SignerContext);

  useEffect(() => {
    const savedInfo = storage.getJson<Partial<typeof shippingInfo> | null>(
      STORAGE_KEYS.SHIPPING_INFO,
      null
    );
    if (savedInfo) {
      setShippingInfo((prev) => ({ ...prev, ...savedInfo }));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const syncPriceAndInventory = async () => {
      if (
        product.price === undefined ||
        !Number.isFinite(product.price) ||
        product.price <= 0
      ) {
        if (!cancelled) {
          setResolvedPriceSats(null);
          setIsCheckingInventory(false);
        }
        return;
      }

      let expectedAmountSats: number;
      if (isSatCurrency(product.currency)) {
        expectedAmountSats = Math.ceil(product.price);
        if (!cancelled) {
          setResolvedPriceSats(expectedAmountSats);
          setPriceConversionFailed(false);
        }
      } else {
        try {
          expectedAmountSats = await resolveZapsnagAmountSats(product);
          if (!cancelled) {
            setResolvedPriceSats(expectedAmountSats);
            setPriceConversionFailed(false);
          }
        } catch (e) {
          console.error("Failed to resolve Zapsnag price in sats", e);
          if (!cancelled) {
            setResolvedPriceSats(null);
            setPriceConversionFailed(true);
            setIsCheckingInventory(false);
          }
          return;
        }
      }

      if (
        !nostrManager ||
        !product.id ||
        !product.quantity ||
        product.quantity <= 0
      ) {
        if (!cancelled) {
          setIsCheckingInventory(false);
        }
        return;
      }

      try {
        const { zapRecipientPubkey } = await getSellerZapContext(
          nostrManager,
          product.pubkey
        );
        const filter = { kinds: [9735], "#e": [product.id] };
        const events = await nostrManager.fetch([filter]);
        let count = 0;
        for (const event of events) {
          const result = validateSingleReceipt(event, {
            productId: product.id,
            expectedRecipientPubkey: zapRecipientPubkey,
            expectedReceiptSignerPubkey: zapRecipientPubkey,
            // Most NIP-57 clients put the seller's own pubkey in 'p', not
            // the LNURL provider's signing key — accept both so zaps made
            // outside Shopstr still count toward inventory.
            alternateRecipientPubkeys: [product.pubkey],
            expectedAmountSats,
            // Buyers may tip above the listed price; require at least the
            // product price so a forged "sale" still costs a real full-price
            // zap (prevents cheap sold-out griefing). Note: sales made
            // before a price increase will no longer count.
            allowOverpayment: true,
            minTimestamp: 0,
            skipFreshnessCheck: true,
          });
          if (result.valid) count++;
        }
        if (!cancelled) {
          setSoldCount(count);
        }
      } catch (e) {
        console.error("Failed to check inventory", e);
      } finally {
        if (!cancelled) {
          setIsCheckingInventory(false);
        }
      }
    };
    syncPriceAndInventory();
    return () => {
      cancelled = true;
    };
  }, [nostrManager, product]);

  const handleBuy = async () => {
    let originalWebLN: any;
    let nwcProvider: NostrWebLNProvider | null = null;
    if (!signer || !isLoggedIn || !userPubkey) {
      alert("Please sign in to purchase.");
      return;
    }

    if (!nostrManager) {
      alert("Connection error: unable to verify payment.");
      setLoading(false);
      return;
    }

    if (
      product.price === undefined ||
      !Number.isFinite(product.price) ||
      product.price <= 0
    ) {
      alert("Could not determine a valid price. Cannot Zap.");
      return;
    }

    setLoading(true);
    setStatus("Resolving price & seller address...");
    try {
      const amountSats = await resolveZapsnagAmountSats(product);
      setResolvedPriceSats(amountSats);
      setPriceConversionFailed(false);

      const { lightningAddress: ln, zapRecipientPubkey } =
        await getSellerZapContext(nostrManager, product.pubkey);

      if (product.quantity && product.quantity > 0) {
        setStatus("Checking remaining stock...");
        const receiptEvents = await nostrManager.fetch([
          { kinds: [9735], "#e": [product.id] },
        ]);
        let liveSoldCount = 0;
        for (const event of receiptEvents) {
          const result = validateSingleReceipt(event, {
            productId: product.id,
            expectedRecipientPubkey: zapRecipientPubkey,
            expectedReceiptSignerPubkey: zapRecipientPubkey,
            alternateRecipientPubkeys: [product.pubkey],
            expectedAmountSats: amountSats,
            allowOverpayment: true,
            minTimestamp: 0,
            skipFreshnessCheck: true,
          });
          if (result.valid) liveSoldCount++;
        }
        setSoldCount(liveSoldCount);
        if (liveSoldCount >= product.quantity) {
          throw new Error("This item is sold out.");
        }
      }

      originalWebLN = (window as any).webln;
      const nwcString = unlockedNWCString
        ? unlockedNWCString
        : hasStoredConnection
          ? await ensureUnlocked?.()
          : null;
      if (nwcString) {
        nwcProvider = new NostrWebLNProvider({
          nostrWalletConnectUrl: nwcString,
        });
        await nwcProvider.enable();
        (window as any).webln = nwcProvider;
      } else if (typeof (window as any).webln !== "undefined") {
        await (window as any).webln.enable();
      } else {
        throw new Error(
          "No wallet connected. Please connect a wallet in Settings."
        );
      }

      setStatus("Encrypting shipping info...");
      const ephemeralPrivBytes = generateSecretKey();
      const ephemeralPubHex = getPublicKey(ephemeralPrivBytes);

      const orderId = crypto.randomUUID();
      // Build and sign the order event before payment so signer/encryption
      // failures happen before any sats leave the buyer's wallet.
      await registerOrderParticipantsOnServer(signer, orderId, product);
      const shippingMessage = JSON.stringify({
        type: "zapsnag_order",
        orderId: orderId,
        item: product.id,
        shipping: shippingInfo,
      });

      const giftWrap = await constructGiftWrappedEvent(
        userPubkey,
        product.pubkey,
        shippingMessage,
        "zapsnag-order",
        {
          isOrder: true,
          orderId: orderId,
          buyerPubkey: userPubkey,
        }
      );

      const seal = await constructMessageSeal(
        signer,
        giftWrap,
        userPubkey,
        product.pubkey
      );
      const finalEvent = await constructMessageGiftWrap(
        seal,
        ephemeralPubHex,
        ephemeralPrivBytes,
        product.pubkey
      );

      setStatus("Paying via Lightning...");

      const userRelays = getStoredRelays();
      const targetRelays =
        userRelays.length > 0
          ? userRelays
          : ["wss://relay.damus.io", "wss://nos.lol"];

      const zapArgs = {
        satoshi: amountSats,
        comment: `Order #${orderId}`,
        e: product.id,
        relays: targetRelays,
      };

      const startTime = Math.floor(Date.now() / 1000);
      const response = await ln.zap(zapArgs);

      if (!response?.preimage) {
        throw new Error(
          "Payment was not confirmed (missing preimage). Please try again."
        );
      }

      storage.setJson(STORAGE_KEYS.SHIPPING_INFO, shippingInfo);

      setStatus("Sending order details...");
      try {
        await sendGiftWrappedMessageEvent(nostrManager!, finalEvent, signer, {
          requireDurableCache: true,
          requireRelayDelivery: true,
        });
      } catch (dmError: any) {
        console.error("Failed to send order DM after payment:", dmError);
        alert(
          `Payment went through (Order #${orderId}), but sending your order details failed: ${dmError?.message || "relay error"}. Please contact the seller with this Order ID instead of paying again.`
        );
        return;
      }

      setStatus("Verifying receipt...");
      const receiptResult = await validateZapReceipt(nostrManager, {
        productId: product.id,
        expectedRecipientPubkey: zapRecipientPubkey,
        expectedReceiptSignerPubkey: zapRecipientPubkey,
        expectedAmountSats: amountSats,
        minTimestamp: startTime,
        expectedPreimage: response.preimage,
      });

      if (receiptResult.valid) {
        alert(
          "Order Placed & Verified! Preimage: " +
            response.preimage.substring(0, 8) +
            "..."
        );
      } else {
        alert(
          "Payment sent (Preimage received), but receipt not found on relay yet. Order is likely successful."
        );
      }
      onClose();
    } catch (e: any) {
      console.error(e);
      alert("Order failed: " + e.message);
    } finally {
      if ((window as any).webln !== originalWebLN) {
        (window as any).webln = originalWebLN;
      }
      try {
        nwcProvider?.close?.();
      } catch {
        // Ignore provider cleanup failures
      }
      setLoading(false);
      setStatus("");
    }
  };

  const isValid =
    shippingInfo.name &&
    shippingInfo.address &&
    shippingInfo.city &&
    shippingInfo.zip &&
    shippingInfo.country;

  // Inventory Logic
  const hasQuantityLimit = product.quantity && product.quantity > 0;
  const isSoldOut = hasQuantityLimit ? soldCount >= product.quantity! : false;
  const remaining = hasQuantityLimit ? product.quantity! - soldCount : null;

  return (
    <>
      <Button
        className={`${SHOPSTRBUTTONCLASSNAMES} w-full text-lg font-bold disabled:opacity-50`}
        onClick={onOpen}
        startContent={!isSoldOut ? <BoltIcon className="h-6 w-6" /> : null}
        isDisabled={isSoldOut || isCheckingInventory}
      >
        {isCheckingInventory
          ? "Checking Stock..."
          : priceConversionFailed
            ? "Price unavailable"
            : isSoldOut
              ? "Sold Out"
              : remaining !== null
                ? `Zap to Buy (${remaining} left)`
                : resolvedPriceSats !== null
                  ? `Zap to Buy (${resolvedPriceSats} sats)`
                  : `Zap to Buy (${product.price} ${product.currency || "sats"})`}
      </Button>

      <Modal isOpen={isOpen} onClose={onClose} size="2xl">
        <ModalContent>
          <ModalHeader>⚡ Zapsnag: {product.title}</ModalHeader>
          <ModalBody>
            <p className="mb-4 text-sm text-gray-500">
              Flash Sale! Enter your shipping details once, and we&apos;ll
              remember them for next time. Data is encrypted (NIP-17) and sent
              only to the seller.
            </p>

            <div className="flex flex-col gap-4">
              <Input
                label="Full Name"
                placeholder="Satoshi Nakamoto"
                value={shippingInfo.name}
                onValueChange={(v) =>
                  setShippingInfo({ ...shippingInfo, name: v })
                }
                isRequired
              />
              <Input
                label="Street Address"
                placeholder="123 Bitcoin Blvd"
                value={shippingInfo.address}
                onValueChange={(v) =>
                  setShippingInfo({ ...shippingInfo, address: v })
                }
                isRequired
              />
              <Input
                label="Apartment, Suite, Unit (Optional)"
                placeholder="Apt 4B"
                value={shippingInfo.unit}
                onValueChange={(v) =>
                  setShippingInfo({ ...shippingInfo, unit: v })
                }
              />

              <div className="flex gap-2">
                <Input
                  label="City"
                  placeholder="New York"
                  className="flex-1"
                  value={shippingInfo.city}
                  onValueChange={(v) =>
                    setShippingInfo({ ...shippingInfo, city: v })
                  }
                  isRequired
                />
                <Input
                  label="State / Province"
                  placeholder="NY"
                  className="w-1/3"
                  value={shippingInfo.state}
                  onValueChange={(v) =>
                    setShippingInfo({ ...shippingInfo, state: v })
                  }
                />
              </div>

              <div className="flex gap-2">
                <Input
                  label="Postal / Zip Code"
                  placeholder="10001"
                  className="w-1/2"
                  value={shippingInfo.zip}
                  onValueChange={(v) =>
                    setShippingInfo({ ...shippingInfo, zip: v })
                  }
                  isRequired
                />
                <Input
                  label="Country"
                  placeholder="USA"
                  className="w-1/2"
                  value={shippingInfo.country}
                  onValueChange={(v) =>
                    setShippingInfo({ ...shippingInfo, country: v })
                  }
                  isRequired
                />
              </div>
            </div>

            <div className="py-6 text-center text-xl font-bold">
              {resolvedPriceSats !== null ? (
                isSatCurrency(product.currency) ? (
                  <>Total: {resolvedPriceSats} sats</>
                ) : (
                  <>
                    Total: {resolvedPriceSats} sats ({product.price}{" "}
                    {product.currency})
                  </>
                )
              ) : priceConversionFailed ? (
                <>Unable to resolve sats price for {product.currency}</>
              ) : (
                <>Resolving sats total...</>
              )}
            </div>

            <Button
              isLoading={loading}
              className={SHOPSTRBUTTONCLASSNAMES}
              onClick={handleBuy}
              isDisabled={!isValid || loading || priceConversionFailed}
            >
              {loading ? status : "Confirm & Zap"}
            </Button>
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
}
