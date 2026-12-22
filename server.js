const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());

// Initialize Firebase Admin SDK from Render Environment Variables
let db = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT && process.env.FIREBASE_DB_URL) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: process.env.FIREBASE_DB_URL
    });
    db = admin.database();
    console.log("Firebase Admin connected successfully.");
  } else {
    console.warn("Missing FIREBASE_SERVICE_ACCOUNT or FIREBASE_DB_URL env vars.");
  }
} catch (err) {
  console.error("Firebase init failed:", err.message);
}

app.get("/", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "TradeX API",
    firebaseConnected: Boolean(db),
    health: "/health"
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "TradeX API",
    firebaseConnected: Boolean(db),
    time: new Date().toISOString()
  });
});

// Create a new P2P order in Firebase
app.post("/api/orders", async (req, res) => {
  if (!db) return res.status(503).json({ error: "Database not connected." });
  const { adId, trader, side, price, amountInr, buyerEmail, upi } = req.body;
  if (!trader || !side || !price) {
    return res.status(400).json({ error: "Missing required order fields." });
  }
  try {
    const id = "TX" + Date.now();
    const order = {
      id,
      adId: adId || null,
      trader,
      side,
      price: Number(price),
      amountInr: Number(amountInr) || 0,
      buyerEmail: buyerEmail || "guest",
      upi: upi || "",
      utr: null,
      status: "PENDING_PAYMENT",
      createdAt: new Date().toISOString()
    };
    await db.ref(`tradex/orders/${id}`).set(order);
    res.status(201).json(order);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Submit 12-digit UTR for an order
app.post("/api/orders/:id/utr", async (req, res) => {
  if (!db) return res.status(503).json({ error: "Database not connected." });
  const { utr } = req.body;
  if (!/^\d{12}$/.test(utr || "")) {
    return res.status(400).json({ error: "UTR must be exactly 12 digits." });
  }
  try {
    const orderRef = db.ref(`tradex/orders/${req.params.id}`);
    const snap = await orderRef.once("value");
    if (!snap.exists()) return res.status(404).json({ error: "Order not found." });

    await orderRef.update({
      utr,
      status: "AWAITING_RELEASE",
      utrSubmittedAt: new Date().toISOString()
    });
    const updated = (await orderRef.once("value")).val();
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: List all orders
app.get("/api/orders", async (req, res) => {
  if (!db) return res.status(503).json({ error: "Database not connected." });
  try {
    const snap = await db.ref("tradex/orders").once("value");
    const data = snap.val() || {};
    res.json(Object.values(data).reverse());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Release or Cancel an order
app.post("/api/orders/:id/status", async (req, res) => {
  if (!db) return res.status(503).json({ error: "Database not connected." });
  const { status } = req.body;
  if (!["RELEASED", "CANCELLED"].includes(status)) {
    return res.status(400).json({ error: "Status must be RELEASED or CANCELLED." });
  }
  try {
    const orderRef = db.ref(`tradex/orders/${req.params.id}`);
    const snap = await orderRef.once("value");
    if (!snap.exists()) return res.status(404).json({ error: "Order not found." });

    await orderRef.update({ status, updatedAt: new Date().toISOString() });
    res.json((await orderRef.once("value")).val());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log(`TradeX API running on port ${PORT}`));
