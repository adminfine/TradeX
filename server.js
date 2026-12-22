import express from "express";
import cors from "cors";
import admin from "firebase-admin";
import { ethers } from "ethers";

const app = express();
app.use(cors({
  origin: [
    "https://adminfine.github.io",
    "http://localhost:3000",
    "http://127.0.0.1:5500"
  ]
}));
app.use(express.json({ limit: "1mb" }));

function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const cleaned = raw.trim().replace(/^['"]|['"]$/g, "");
    const parsed = JSON.parse(cleaned);
    if (typeof parsed.private_key === "string") {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    return parsed;
  } catch (err) {
    console.error("FIREBASE_SERVICE_ACCOUNT_JSON parse error:", err.message);
    return null;
  }
}

if (!admin.apps.length) {
  const svc = loadServiceAccount();
  const dbUrl =
    process.env.FIREBASE_DATABASE_URL ||
    "https://tradex-e7d35-default-rtdb.asia-southeast1.firebasedatabase.app";

  admin.initializeApp({
    credential: svc ? admin.credential.cert(svc) : admin.credential.applicationDefault(),
    databaseURL: dbUrl
  });
  console.log("Firebase Admin initialized:", svc ? `cert:${svc.project_id}` : "ADC_FALLBACK");
}

const db = admin.database();
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "shadowmonster284@gmail.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function extractBearerToken(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

async function verifyAuth(req, res, next) {
  try {
    const token = extractBearerToken(req);
    if (!token) return res.status(401).json({ error: "Missing bearer token" });
    req.user = await admin.auth().verifyIdToken(token);
    next();
  } catch (err) {
    console.error("verifyIdToken failed:", err?.code || err?.message || err);
    res.status(401).json({ error: "Invalid token" });
  }
}

function requireAdmin(req, res, next) {
  const email = (req.user?.email || "").toLowerCase();
  if (!ADMIN_EMAILS.includes(email)) {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

app.get("/", (_req, res) =>
  res.json({ ok: true, service: "tradex-api-v3", health: "/health", proofs: "rtdb-fallback" })
);
app.get("/health", (_req, res) =>
  res.json({ ok: true, service: "tradex-api-v3", escrow: "server-backed" })
);

// 1. Create unique BEP-20 deposit address per user (BIP-44 HD derivation)
app.post("/api/wallet/create", verifyAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const walletRef = db.ref(`users/${uid}/wallet`);
    const existing = await walletRef.get();
    if (existing.exists() && existing.val()?.deposit_address) {
      return res.json({ ok: true, address: existing.val().deposit_address, existing: true });
    }

    const mnemonic = (process.env.MASTER_WALLET_MNEMONIC || "").trim();
    if (!mnemonic) {
      return res.status(500).json({ error: "MASTER_WALLET_MNEMONIC not configured on server" });
    }

    const counterSnap = await db.ref("config/wallet_index").transaction((cur) => (Number(cur) || 0) + 1);
    const index = Number(counterSnap.snapshot.val());
    if (!Number.isInteger(index) || index < 1) {
      return res.status(500).json({ error: "Failed to allocate derivation index" });
    }

    const hdNode = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/60'/0'/0/${index}`);

    await walletRef.update({
      deposit_address: hdNode.address,
      derivation_index: index,
      network: "BEP-20",
      usdt_available: Number(existing.val()?.usdt_available || 0),
      usdt_escrow: Number(existing.val()?.usdt_escrow || 0),
      createdAt: Date.now()
    });

    res.json({ ok: true, address: hdNode.address, network: "BEP-20" });
  } catch (err) {
    console.error("/api/wallet/create error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Verify BEP-20 USDT deposit txHash with 3-confirmation check & idempotency
app.post("/api/crypto/verify-deposit", verifyAuth, async (req, res) => {
  try {
    const { txHash } = req.body || {};
    if (!txHash || !/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
      return res.status(400).json({ error: "Invalid txHash format" });
    }

    const txKey = txHash.toLowerCase();
    const txLockRef = db.ref(`processed_tx_hashes/${txKey}`);
    if ((await txLockRef.get()).exists()) {
      return res.status(409).json({ error: "Transaction already credited" });
    }

    const rpcUrl = process.env.BSC_RPC_URL;
    const usdtContract = (
      process.env.USDT_BEP20_CONTRACT || "0x55d398326f99059fF775485246999027B3197955"
    ).toLowerCase();
    if (!rpcUrl) return res.status(500).json({ error: "BSC_RPC_URL not configured" });

    const uid = req.user.uid;
    const walletSnap = await db.ref(`users/${uid}/wallet`).get();
    const depositAddr = (walletSnap.val()?.deposit_address || "").toLowerCase();
    if (!depositAddr) return res.status(400).json({ error: "Create a wallet address first" });

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ error: "Transaction failed or pending" });
    }

    const confirmations = (await provider.getBlockNumber()) - receipt.blockNumber + 1;
    if (confirmations < 3) {
      return res.status(400).json({ error: `Wait for 3 confirmations (${confirmations}/3)` });
    }

    const transferTopic = ethers.id("Transfer(address,address,uint256)");
    let creditedAmount = 0;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() === usdtContract && log.topics[0] === transferTopic) {
        const toAddr = ethers.getAddress("0x" + log.topics[2].slice(26)).toLowerCase();
        if (toAddr === depositAddr) {
          creditedAmount += Number(ethers.formatUnits(log.data, 18));
        }
      }
    }

    if (creditedAmount <= 0) {
      return res.status(400).json({ error: "No USDT transfer to your deposit address found" });
    }

    const lockTx = await txLockRef.transaction((cur) =>
      cur ? cur : { uid, amount: creditedAmount, confirmations, verifiedAt: Date.now() }
    );
    if (!lockTx.committed) {
      return res.status(409).json({ error: "Transaction already credited" });
    }

    await db
      .ref(`users/${uid}/wallet/usdt_available`)
      .transaction((bal) => Number(((Number(bal) || 0) + creditedAmount).toFixed(4)));

    res.json({ ok: true, creditedAmount, confirmations });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Create P2P order and lock seller's USDT into escrow atomically
app.post("/api/orders/create", verifyAuth, async (req, res) => {
  try {
    const { adId, inrAmount, side } = req.body || {};
    const inr = Number(inrAmount || 0);
    if (!adId || inr <= 0) return res.status(400).json({ error: "Valid adId and inrAmount required" });

    const adSnap = await db.ref(`ads/${adId}`).get();
    if (!adSnap.exists()) return res.status(404).json({ error: "Ad not found" });
    const ad = adSnap.val();
    if (ad.active === false) return res.status(400).json({ error: "Ad is inactive" });

    const min = Number(ad.min || 500);
    const max = Number(ad.max || 100000);
    if (inr < min || inr > max) {
      return res.status(400).json({ error: `Amount must be between ₹${min} and ₹${max}` });
    }

    const rate = Number(ad.price || 88.4);
    const cryptoAmount = Number((inr / rate).toFixed(4));
    const orderSide = side === "SELL" ? "SELL" : "BUY";
    const buyerUid = orderSide === "BUY" ? req.user.uid : ad.ownerUid || "merchant";
    const sellerUid = orderSide === "SELL" ? req.user.uid : ad.ownerUid || "merchant";

    const sellerWalletRef = db.ref(`users/${sellerUid}/wallet`);
    const sellerWalletSnap = await sellerWalletRef.get();
    const shouldLockEscrow = sellerUid !== "merchant" || sellerWalletSnap.exists();

    if (shouldLockEscrow) {
      let insufficientBalance = false;
      const txResult = await sellerWalletRef.transaction((w) => {
        if (!w) return w;
        const avail = Number(w.usdt_available || 0);
        const escrow = Number(w.usdt_escrow || 0);
        if (avail < cryptoAmount) {
          insufficientBalance = true;
          return;
        }
        insufficientBalance = false;
        return {
          ...w,
          usdt_available: Number((avail - cryptoAmount).toFixed(4)),
          usdt_escrow: Number((escrow + cryptoAmount).toFixed(4))
        };
      });
      if (!txResult.committed || insufficientBalance) {
        return res.status(400).json({ error: "Seller has insufficient available USDT for escrow" });
      }
    }

    const orderRef = db.ref("orders").push();
    const order = {
      adId,
      side: orderSide,
      asset: ad.asset || "USDT",
      buyerUid,
      sellerUid,
      payDetails: ad.payDetails || "UPI: tradex@upi",
      inrAmount: inr,
      cryptoAmount,
      rate,
      escrowLocked: shouldLockEscrow,
      status: "ESCROW_ACTIVE",
      expiresAt: Date.now() + 15 * 60 * 1000,
      createdAt: Date.now()
    };
    await orderRef.set(order);
    res.json({ ok: true, orderId: orderRef.key, order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Buyer submits 12-digit UTR & optional screenshot proof URL
app.post("/api/orders/:orderId/mark-paid", verifyAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { utr, proofUrl, proofDataUrl } = req.body || {};
    if (!/^\d{12}$/.test(String(utr || ""))) {
      return res.status(400).json({ error: "Valid 12-digit UTR is required" });
    }
    if (proofDataUrl && String(proofDataUrl).length > 480000) {
      return res.status(400).json({ error: "Screenshot proof too large. Please upload a smaller image." });
    }

    const orderRef = db.ref(`orders/${orderId}`);
    const snap = await orderRef.get();
    if (!snap.exists()) return res.status(404).json({ error: "Order not found" });
    const o = snap.val();
    if (o.buyerUid !== req.user.uid) return res.status(403).json({ error: "Only the buyer can mark paid" });
    if (o.status !== "ESCROW_ACTIVE") {
      return res.status(400).json({ error: `Cannot mark paid from status ${o.status}` });
    }

    const patch = { utr: String(utr), status: "PAID_AWAITING_RELEASE", paidAt: Date.now() };
    if (proofUrl) patch.proofUrl = String(proofUrl);
    if (proofDataUrl) {
      patch.proofDataUrl = String(proofDataUrl);
      await db.ref(`order_proofs/${orderId}/latest`).set({
        dataUrl: String(proofDataUrl),
        uploadedBy: req.user.uid,
        ts: Date.now()
      });
    }
    await orderRef.update(patch);

    res.json({ ok: true, status: "PAID_AWAITING_RELEASE" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Buyer or Seller raises a dispute
app.post("/api/orders/:orderId/dispute", verifyAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const orderRef = db.ref(`orders/${orderId}`);
    const snap = await orderRef.get();
    if (!snap.exists()) return res.status(404).json({ error: "Order not found" });
    const o = snap.val();
    if (o.buyerUid !== req.user.uid && o.sellerUid !== req.user.uid) {
      return res.status(403).json({ error: "Not a party to this order" });
    }
    if (["COMPLETED", "CANCELLED"].includes(o.status)) {
      return res.status(400).json({ error: "Order already finalized" });
    }
    await orderRef.update({ status: "DISPUTED", disputedBy: req.user.uid, disputedAt: Date.now() });
    res.json({ ok: true, status: "DISPUTED" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Seller or Admin releases escrow -> credits buyer's usdt_available
app.post("/api/orders/:orderId/release", verifyAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || "").toLowerCase());
    const orderRef = db.ref(`orders/${orderId}`);
    const snap = await orderRef.get();
    if (!snap.exists()) return res.status(404).json({ error: "Order not found" });
    const o = snap.val();

    if (o.sellerUid !== req.user.uid && !isAdmin) {
      return res.status(403).json({ error: "Only seller or admin can release escrow" });
    }
    if (["COMPLETED", "CANCELLED"].includes(o.status)) {
      return res.status(400).json({ error: "Order already finalized" });
    }

    const amt = Number(o.cryptoAmount || 0);
    if (o.escrowLocked && o.sellerUid !== "merchant") {
      await db
        .ref(`users/${o.sellerUid}/wallet/usdt_escrow`)
        .transaction((cur) => Math.max(0, Number(((Number(cur) || 0) - amt).toFixed(4))));
    }
    if (o.buyerUid !== "merchant") {
      await db
        .ref(`users/${o.buyerUid}/wallet/usdt_available`)
        .transaction((cur) => Number(((Number(cur) || 0) + amt).toFixed(4)));
    }

    await orderRef.update({ status: "COMPLETED", releasedBy: req.user.uid, resolvedAt: Date.now() });
    res.json({ ok: true, status: "COMPLETED", releasedAmount: amt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Seller or Admin cancels order -> refunds escrow back to seller's usdt_available
app.post("/api/orders/:orderId/cancel", verifyAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || "").toLowerCase());
    const orderRef = db.ref(`orders/${orderId}`);
    const snap = await orderRef.get();
    if (!snap.exists()) return res.status(404).json({ error: "Order not found" });
    const o = snap.val();

    if (o.sellerUid !== req.user.uid && !isAdmin) {
      return res.status(403).json({ error: "Only admin or seller can cancel/refund" });
    }
    if (["COMPLETED", "CANCELLED"].includes(o.status)) {
      return res.status(400).json({ error: "Order already finalized" });
    }

    const amt = Number(o.cryptoAmount || 0);
    if (o.escrowLocked && o.sellerUid !== "merchant") {
      await db.ref(`users/${o.sellerUid}/wallet`).transaction((w) => {
        if (!w) return w;
        const escrow = Math.max(0, Number(((Number(w.usdt_escrow) || 0) - amt).toFixed(4)));
        const avail = Number(((Number(w.usdt_available) || 0) + amt).toFixed(4));
        return { ...w, usdt_escrow: escrow, usdt_available: avail };
      });
    }

    await orderRef.update({ status: "CANCELLED", cancelledBy: req.user.uid, resolvedAt: Date.now() });
    res.json({ ok: true, status: "CANCELLED", refundedAmount: amt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Request BEP-20 withdrawal (locks funds until admin approves)
app.post("/api/wallet/withdraw", verifyAuth, async (req, res) => {
  try {
    const { toAddress, amount } = req.body || {};
    const amt = Number(amount || 0);
    if (!ethers.isAddress(toAddress || "") || amt <= 0) {
      return res.status(400).json({ error: "Valid BEP-20 address and positive amount required" });
    }

    const uid = req.user.uid;
    const walletRef = db.ref(`users/${uid}/wallet`);
    let insufficientBalance = false;
    const txResult = await walletRef.transaction((w) => {
      if (!w) return w;
      const avail = Number(w.usdt_available || 0);
      const escrow = Number(w.usdt_escrow || 0);
      if (avail < amt) {
        insufficientBalance = true;
        return;
      }
      insufficientBalance = false;
      return {
        ...w,
        usdt_available: Number((avail - amt).toFixed(4)),
        usdt_escrow: Number((escrow + amt).toFixed(4))
      };
    });

    if (!txResult.committed || insufficientBalance) {
      return res.status(400).json({ error: "Insufficient available USDT" });
    }

    const reqRef = db.ref("withdraw_requests").push();
    await reqRef.set({
      uid,
      email: req.user.email || "",
      toAddress: ethers.getAddress(toAddress),
      amount: amt,
      status: "PENDING",
      createdAt: Date.now()
    });

    res.json({ ok: true, requestId: reqRef.key, status: "PENDING" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 9. Admin approves or rejects withdrawal request
app.post("/api/admin/withdraw/:reqId/:action", verifyAuth, requireAdmin, async (req, res) => {
  try {
    const { reqId, action } = req.params;
    const { txHash } = req.body || {};
    if (!["approve", "reject"].includes(action)) return res.status(400).json({ error: "Invalid action" });

    const wRef = db.ref(`withdraw_requests/${reqId}`);
    const snap = await wRef.get();
    if (!snap.exists()) return res.status(404).json({ error: "Withdrawal request not found" });
    const wr = snap.val();
    if (wr.status !== "PENDING") return res.status(400).json({ error: "Already processed" });

    const amt = Number(wr.amount || 0);
    if (action === "approve") {
      await db
        .ref(`users/${wr.uid}/wallet/usdt_escrow`)
        .transaction((cur) => Math.max(0, Number(((Number(cur) || 0) - amt).toFixed(4))));
      await wRef.update({ status: "APPROVED", txHash: String(txHash || ""), resolvedAt: Date.now() });
    } else {
      await db.ref(`users/${wr.uid}/wallet`).transaction((w) => {
        if (!w) return w;
        return {
          ...w,
          usdt_escrow: Math.max(0, Number(((Number(w.usdt_escrow) || 0) - amt).toFixed(4))),
          usdt_available: Number(((Number(w.usdt_available) || 0) + amt).toFixed(4))
        };
      });
      await wRef.update({ status: "REJECTED", resolvedAt: Date.now() });
    }

    res.json({ ok: true, status: action === "approve" ? "APPROVED" : "REJECTED" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`TradeX v2 API running on :${PORT}`));
