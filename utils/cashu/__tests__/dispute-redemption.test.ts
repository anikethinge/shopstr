import { Proof } from "@cashu/cashu-ts";

import { storage, STORAGE_KEYS } from "@/utils/storage";

const mockGetLocalStorageData = jest.fn(() => ({
  mints: storage.getJson<string[]>(STORAGE_KEYS.MINTS, []),
  tokens: storage.getJson<Proof[]>(STORAGE_KEYS.TOKENS, []),
  history: storage.getJson<any[]>(STORAGE_KEYS.HISTORY, []),
}));

jest.mock("@/utils/nostr/nostr-helper-functions", () => ({
  getLocalStorageData: () => mockGetLocalStorageData(),
  publishProofEvent: jest.fn().mockResolvedValue(undefined),
  publishWalletEvent: jest.fn().mockResolvedValue(undefined),
}));

const verifyEventMock = jest.fn().mockReturnValue(true);
jest.mock("nostr-tools", () => ({
  ...jest.requireActual("nostr-tools"),
  verifyEvent: (...args: unknown[]) => verifyEventMock(...args),
}));

const mockDecodeToken = jest.fn();
const mockLoadMint = jest.fn().mockResolvedValue(undefined);
const mockReceive = jest.fn();

jest.mock("@cashu/cashu-ts", () => ({
  ...jest.requireActual("@cashu/cashu-ts"),
  getTokenMetadata: jest.fn().mockReturnValue({
    mint: "https://mint.example",
    unit: "sat",
  }),
  signP2PKProof: jest.fn((proof: any, privkey: string) => ({
    ...proof,
    witness: { signatures: [`sig-from-${privkey}-for-${proof.secret}`] },
  })),
  Mint: jest.fn().mockImplementation(() => ({})),
  Wallet: jest.fn().mockImplementation(() => ({
    loadMint: mockLoadMint,
    decodeToken: mockDecodeToken,
    receive: mockReceive,
  })),
}));

import {
  getLocalStorageData,
  publishProofEvent,
  publishWalletEvent,
} from "@/utils/nostr/nostr-helper-functions";
import { Mint as CashuMint, Wallet as CashuWallet } from "@cashu/cashu-ts";
import {
  createPartialRedemption,
  combineAndRedeem,
  findIncomingEscrowPayload,
} from "../dispute-redemption";

const mkProof = (secret: string, amount = 10): Proof =>
  ({
    id: "00d0a1b24d1c1a53",
    amount,
    secret,
    C: `C-${secret}`,
  }) as unknown as Proof;

describe("createPartialRedemption", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("decodes the token and returns one signature per original, undecorated proof", async () => {
    const proofs = [mkProof("secret-a"), mkProof("secret-b")];
    mockDecodeToken.mockReturnValue({ mint: "https://mint.example", proofs });

    const result = await createPartialRedemption(
      "cashuAtoken",
      "buyer-privkey"
    );

    expect(result.proofs).toBe(proofs);
    expect(result.proofs.every((p) => p.witness === undefined)).toBe(true);
    expect(result.partialSigs).toEqual([
      "sig-from-buyer-privkey-for-secret-a",
      "sig-from-buyer-privkey-for-secret-b",
    ]);
    expect(result.unit).toBe("sat");
    expect(mockLoadMint).toHaveBeenCalledTimes(1);
  });
});

describe("combineAndRedeem", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
  });

  it("combines two signature sets into each proof's witness and calls wallet.receive with no privkey option", async () => {
    const setJson = jest.spyOn(storage, "setJson");
    const proofs = [mkProof("secret-a"), mkProof("secret-b")];
    const freshProofs = [mkProof("fresh-a"), mkProof("fresh-b")];
    mockReceive.mockResolvedValue(freshProofs);

    const nostr = {} as any;
    const signer = {} as any;

    const result = await combineAndRedeem({
      proofs,
      sig1: ["buyer-sig-a", "buyer-sig-b"],
      sig2: ["seller-sig-a", "seller-sig-b"],
      tokenMint: "https://mint.example",
      tokenAmount: 20,
      nostr,
      signer,
      mints: [],
      tokens: [],
      history: [],
    });

    expect(result).toEqual({ success: true });

    expect(mockReceive).toHaveBeenCalledTimes(1);
    const [receivedProofs, receivedOptions] = mockReceive.mock.calls[0]!;
    expect(receivedOptions).toBeUndefined();
    expect(receivedProofs).toEqual([
      {
        ...proofs[0],
        witness: JSON.stringify({
          signatures: ["buyer-sig-a", "seller-sig-a"],
        }),
      },
      {
        ...proofs[1],
        witness: JSON.stringify({
          signatures: ["buyer-sig-b", "seller-sig-b"],
        }),
      },
    ]);

    expect(JSON.parse(localStorage.getItem("tokens")!)).toEqual(freshProofs);
    expect(JSON.parse(localStorage.getItem("mints")!)).toEqual([
      "https://mint.example",
    ]);
    expect(setJson).toHaveBeenCalledWith(STORAGE_KEYS.TOKENS, freshProofs);
    expect(setJson).toHaveBeenCalledWith(STORAGE_KEYS.MINTS, [
      "https://mint.example",
    ]);
    expect(setJson).toHaveBeenCalledWith(
      STORAGE_KEYS.HISTORY,
      expect.any(Array)
    );
    expect(publishProofEvent).toHaveBeenCalledWith(
      nostr,
      signer,
      "https://mint.example",
      freshProofs,
      "in",
      "20"
    );
  });

  it("returns a non-throwing error result when signature counts mismatch", async () => {
    const result = await combineAndRedeem({
      proofs: [mkProof("secret-a")],
      sig1: ["only-one"],
      sig2: [],
      tokenMint: "https://mint.example",
      tokenAmount: 10,
      nostr: {} as any,
      signer: {} as any,
      mints: [],
      tokens: [],
      history: [],
    });

    expect(result.success).toBe(false);
    expect(mockReceive).not.toHaveBeenCalled();
  });

  it("returns a non-throwing error result when the mint rejects the swap", async () => {
    mockReceive.mockRejectedValue(new Error("threshold not met"));

    const result = await combineAndRedeem({
      proofs: [mkProof("secret-a")],
      sig1: ["a"],
      sig2: ["b"],
      tokenMint: "https://mint.example",
      tokenAmount: 10,
      nostr: {} as any,
      signer: {} as any,
      mints: [],
      tokens: [],
      history: [],
    });

    expect(result).toEqual({ success: false, error: "threshold not met" });
  });

  it("reads fresh localStorage state and passes tokenUnit and mint wallet updates", async () => {
    const existingProof = mkProof("existing-secret", 5);
    storage.setJson(STORAGE_KEYS.TOKENS, [existingProof]);
    storage.setJson(STORAGE_KEYS.MINTS, ["https://old-mint.example"]);
    const freshProof = mkProof("fresh-sat", 15);
    mockReceive.mockResolvedValue([freshProof]);

    const result = await combineAndRedeem({
      proofs: [mkProof("locked-secret", 15)],
      sig1: ["sig-1"],
      sig2: ["sig-2"],
      tokenMint: "https://new-mint.example",
      tokenUnit: "sat",
      tokenAmount: 15,
      nostr: {} as any,
      signer: {} as any,
      cashuPubkey: "cashu-pub",
      cashuPrivkey: "cashu-priv",
      mints: [],
      tokens: [],
      history: [],
    });

    expect(result).toEqual({ success: true });
    expect(CashuMint).toHaveBeenCalledWith("https://new-mint.example");
    expect(CashuWallet).toHaveBeenCalledWith(expect.anything(), {
      unit: "sat",
    });
    expect(getLocalStorageData).toBeDefined();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.TOKENS)!)).toEqual([
      existingProof,
      freshProof,
    ]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.MINTS)!)).toEqual([
      "https://old-mint.example",
      "https://new-mint.example",
    ]);
    expect(publishWalletEvent).toHaveBeenCalled();
  });

  it("still succeeds when publishWalletEvent or publishProofEvent fails after localStorage persistence", async () => {
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const freshProof = mkProof("fresh-sat-relay-fail", 15);
    mockReceive.mockResolvedValue([freshProof]);
    (publishWalletEvent as jest.Mock).mockRejectedValueOnce(
      new Error("wallet publish timeout")
    );
    (publishProofEvent as jest.Mock).mockRejectedValueOnce(
      new Error("proof publish timeout")
    );

    const result = await combineAndRedeem({
      proofs: [mkProof("locked-secret-relay-fail", 15)],
      sig1: ["sig-1"],
      sig2: ["sig-2"],
      tokenMint: "https://new-mint.example",
      tokenUnit: "sat",
      tokenAmount: 15,
      nostr: {} as any,
      signer: {} as any,
      cashuPubkey: "cashu-pub",
      cashuPrivkey: "cashu-priv",
    });

    expect(result).toEqual({ success: true });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.TOKENS)!)).toEqual([
      freshProof,
    ]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.MINTS)!)).toEqual([
      "https://new-mint.example",
    ]);
    expect(
      JSON.parse(localStorage.getItem(STORAGE_KEYS.HISTORY)!)
    ).toHaveLength(1);
    expect(consoleWarnSpy).toHaveBeenCalledTimes(2);
    consoleWarnSpy.mockRestore();
  });
});

describe("findIncomingEscrowPayload", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    verifyEventMock.mockReturnValue(true);
  });

  function buildWrappedEscrowPayload(senderPubkey: string) {
    const payload = {
      type: "escrow-dispute",
      orderId: "order-1",
      reason: "buyer opened dispute",
      token: "cashuAtoken",
      amount: 10,
    };
    const rumor = {
      id: "rumor-id",
      pubkey: senderPubkey,
      created_at: 100,
      kind: 14,
      tags: [],
      content: JSON.stringify(payload),
      sig: "rumor-sig",
    };
    const seal = {
      id: "seal-id",
      pubkey: senderPubkey,
      created_at: 99,
      kind: 13,
      tags: [],
      content: "encrypted-rumor",
      sig: "seal-sig",
    };
    const wrap = {
      id: "wrap-id",
      pubkey: "wrap-random-pubkey",
      created_at: 101,
      kind: 1059,
      tags: [["p", "recipient-pubkey"]],
      content: "encrypted-seal",
      sig: "wrap-sig",
    };

    return { payload, rumor, seal, wrap };
  }

  it("returns an escrow payload when the seal author is an expected sender", async () => {
    const { payload, rumor, seal, wrap } =
      buildWrappedEscrowPayload("buyer-pubkey");
    const nostr = { fetch: jest.fn().mockResolvedValue([wrap]) };
    const signer = {
      decrypt: jest
        .fn()
        .mockResolvedValueOnce(JSON.stringify(seal))
        .mockResolvedValueOnce(JSON.stringify(rumor)),
    };

    const result = await findIncomingEscrowPayload(
      nostr as any,
      signer as any,
      "recipient-pubkey",
      "order-1",
      "escrow-dispute",
      { expectedSenderPubkeys: ["buyer-pubkey"] }
    );

    expect(result).toEqual(payload);
  });

  it("rejects an escrow payload whose role data matches but whose seal author is not expected", async () => {
    const { rumor, seal, wrap } = buildWrappedEscrowPayload("attacker-pubkey");
    const nostr = { fetch: jest.fn().mockResolvedValue([wrap]) };
    const signer = {
      decrypt: jest
        .fn()
        .mockResolvedValueOnce(JSON.stringify(seal))
        .mockResolvedValueOnce(JSON.stringify(rumor)),
      sign: jest.fn(),
    };
    global.fetch = jest.fn().mockResolvedValue({ ok: false }) as jest.Mock;

    const result = await findIncomingEscrowPayload(
      nostr as any,
      signer as any,
      "recipient-pubkey",
      "order-1",
      "escrow-dispute",
      { expectedSenderPubkeys: ["buyer-pubkey"] }
    );

    expect(result).toBeNull();
  });

  it("falls back to cached DB gift wraps when relay fetch throws and applies predicate", async () => {
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const { rumor, seal, wrap } = buildWrappedEscrowPayload("buyer-pubkey");
    const noTokenPayload = {
      type: "escrow-dispute",
      orderId: "order-1",
      reason: "no token copy",
    };
    const noTokenRumor = { ...rumor, content: JSON.stringify(noTokenPayload) };
    const noTokenSeal = { ...seal, content: "enc-no-token" };
    const noTokenWrap = {
      ...wrap,
      id: "no-token-wrap",
      created_at: 200,
      content: "enc-no-token-seal",
    };

    const nostr = {
      fetch: jest.fn().mockRejectedValue(new Error("relay timeout")),
    };
    const signer = {
      sign: jest.fn().mockResolvedValue({ id: "signed-http" }),
      decrypt: jest.fn(async (_pk: string, content: string) => {
        if (content === "enc-no-token-seal") return JSON.stringify(noTokenSeal);
        if (content === "enc-no-token") return JSON.stringify(noTokenRumor);
        if (content === "encrypted-seal") return JSON.stringify(seal);
        return JSON.stringify(rumor);
      }),
    };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue([noTokenWrap, wrap]),
    }) as jest.Mock;

    const result = await findIncomingEscrowPayload<any>(
      nostr as any,
      signer as any,
      "recipient-pubkey",
      "order-1",
      "escrow-dispute",
      {
        expectedSenderPubkeys: ["buyer-pubkey"],
        predicate: (payload) => Boolean(payload.token),
      }
    );

    expect(result).toEqual(
      expect.objectContaining({ orderId: "order-1", token: "cashuAtoken" })
    );
    consoleWarnSpy.mockRestore();
  });
});
