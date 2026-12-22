const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

// In-memory starter store (replace with Firebase Admin SDK when ready)
const orders = [];

// Root route (fixes "Cannot GET /")
app.get("/", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "TradeX API",
    health: "/health",
    orders: "/api/orders"
  });
});

// Lightweight health check for UptimeRobot (keeps free Render service awake 24/7)
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "TradeX API",
    time: new Date().toISOString()
  });
});

// Create a new P2P escrow order
app.post("/api/orders", (req, res) => {
  const { trader, side, price, amountInr, buyerEmail } = req.body;
  if (!trader || !side || !price) {
    return res.status(400).json({ error: "Missing required order fields." });
  }
  const order = {
    id: "TX" + Date.now(),
    trader,
    side,
    price,
    amountInr: amountInr || 0,
    buyerEmail: buyerEmail || "guest",
    utr: null,
    status: "PENDING_PAYMENT",
    createdAt: new Date().toISOString()
  };
  orders.push(order);
  res.status(201).json(order);
});

// Submit 12-digit UTR for an order
app.post("/api/orders/:id/utr", (req, res) => {
  const order = orders.find((o) => o.id === req.params.id);
  const { utr } = req.body;
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (!/^\d{12}$/.test(utr || "")) {
    return res.status(400).json({ error: "UTR must be exactly 12 digits." });
  }
  order.utr = utr;
  order.status = "AWAITING_RELEASE";
  res.json(order);
});

// List all orders (for admin.html)
app.get("/api/orders", (req, res) => {
  res.json(orders);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`TradeX API running on port ${PORT}`);
});
