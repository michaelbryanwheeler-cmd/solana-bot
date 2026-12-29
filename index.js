  require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Connection, Keypair, VersionedTransaction } = require('@solana/web3.js');

const app = express();
app.use(express.json({ limit: '64kb' }));

const PORT = Number(process.env.PORT) || 3000;
const HELIUS_RPC_URL = process.env.HELIUS_RPC_URL || 'https://api.mainnet-beta.solana.com';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const LIVE_SWAP_ENABLED = process.env.LIVE_SWAP_ENABLED === 'true';
const JUPITER_API_KEY = process.env.JUPITER_API_KEY || '';
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'data', 'bot-state.json');

const connection = new Connection(HELIUS_RPC_URL, 'confirmed');

const DEFAULT_STRATEGIES = [
  {
    id: 'Strat_A_20x',
    leverage: 20,
    initialStopPct: 0.20,
    trailActivationPct: 0.30,
    trailLockOffsetPct: 0.10,
    isPositionOpen: false,
    position: null,
    stats: { totalTrades: 0, wins: 0, totalPnlPct: 0 }
  },
  {
    id: 'Strat_B_30x',
    leverage: 30,
    initialStopPct: 0.30,
    trailActivationPct: 0.40,
    trailLockOffsetPct: 0.10,
    isPositionOpen: false,
    position: null,
    stats: { totalTrades: 0, wins: 0, totalPnlPct: 0 }
  }
];

let signalState = {
  consecutiveBuyCount: 0,
  consecutiveSellCount: 0
};

let activeStrategies = structuredClone(DEFAULT_STRATEGIES);

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw.signalState) {
      signalState = {
        consecutiveBuyCount: Number(raw.signalState.consecutiveBuyCount) || 0,
        consecutiveSellCount: Number(raw.signalState.consecutiveSellCount) || 0
      };
    }
    if (Array.isArray(raw.activeStrategies) && raw.activeStrategies.length > 0) {
      const defaultsById = new Map(DEFAULT_STRATEGIES.map((s) => [s.id, s]));
      activeStrategies = raw.activeStrategies.map((saved) => {
        const base = defaultsById.get(saved.id) || {};
        return {
          ...structuredClone(base),
          ...saved,
          stats: {
            totalTrades: 0,
            wins: 0,
            totalPnlPct: 0,
            ...(base.stats || {}),
            ...(saved.stats || {})
          }
        };
      });
    }
    console.log(`[State] Loaded persisted state from ${STATE_FILE}`);
  } catch (err) {
    console.error('[State] Failed to load state file, using defaults:', err.message);
  }
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify({ signalState, activeStrategies, updatedAt: new Date().toISOString() }, null, 2)
    );
    fs.renameSync(tmpFile, STATE_FILE);
  } catch (err) {
    console.error('[State] Failed to persist state:', err.message);
  }
}

function timingSafeEquals(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireWebhookAuth(req, res, next) {
  if (!WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'WEBHOOK_SECRET is not configured on server' });
  }
  const headerSecret = req.get('x-webhook-secret') || '';
  const bodySecret = req.body && typeof req.body.secret === 'string' ? req.body.secret : '';
  if (!timingSafeEquals(headerSecret, WEBHOOK_SECRET) && !timingSafeEquals(bodySecret, WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized webhook request' });
  }
  next();
}

function parsePositivePrice(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function loadBurnerKeypair() {
  const raw = process.env.BURNER_PRIVATE_KEY_JSON;
  if (!raw) throw new Error('Missing BURNER_PRIVATE_KEY_JSON env var');
  const secretArray = JSON.parse(raw);
  return Keypair.fromSecretKey(Uint8Array.from(secretArray));
}

async function executeJupiterSwapV2({ inputMint, outputMint, amountRaw }) {
  if (!LIVE_SWAP_ENABLED) {
    return { simulated: true };
  }
  const keypair = loadBurnerKeypair();
  const headers = JUPITER_API_KEY ? { 'x-api-key': JUPITER_API_KEY } : {};

  const orderUrl = new URL('https://api.jup.ag/swap/v2/order');
  orderUrl.searchParams.set('inputMint', inputMint);
  orderUrl.searchParams.set('outputMint', outputMint);
  orderUrl.searchParams.set('amount', String(amountRaw));
  orderUrl.searchParams.set('taker', keypair.publicKey.toBase58());

  const orderRes = await fetch(orderUrl, { headers });
  if (!orderRes.ok) {
    throw new Error(`Jupiter /order failed (${orderRes.status}): ${await orderRes.text()}`);
  }
  const order = await orderRes.json();
  if (!order.transaction) {
    const details = order.errorCode || order.errorMessage || order.error || JSON.stringify(order);
    throw new Error(`Jupiter /order returned no transaction payload (${details})`);
  }
  if (!order.requestId) {
    throw new Error('Jupiter /order returned no requestId');
  }

  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
  tx.sign([keypair]);

  const execRes = await fetch('https://api.jup.ag/swap/v2/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      signedTransaction: Buffer.from(tx.serialize()).toString('base64'),
      requestId: order.requestId
    })
  });
  if (!execRes.ok) {
    throw new Error(`Jupiter /execute failed (${execRes.status}): ${await execRes.text()}`);
  }
  return execRes.json();
}

async function openStrategyPosition(strat, direction, currentPrice) {
  strat.isPositionOpen = true;

  const stopDistanceRatio = strat.initialStopPct / strat.leverage;
  const initialStopLoss =
    direction === 'LONG'
      ? currentPrice * (1 - stopDistanceRatio)
      : currentPrice * (1 + stopDistanceRatio);

  strat.position = {
    type: direction,
    entryPrice: currentPrice,
    highestPriceSeen: currentPrice,
    lowestPriceSeen: currentPrice,
    currentStopLoss: initialStopLoss,
    openedAt: new Date().toISOString()
  };

  console.log(
    `[${strat.id}] Opened ${direction} | Entry: $${currentPrice} | Leverage: ${strat.leverage}x | Stop: $${initialStopLoss.toFixed(4)} | LiveSwap: ${LIVE_SWAP_ENABLED}`
  );

  if (LIVE_SWAP_ENABLED && process.env.INPUT_MINT && process.env.OUTPUT_MINT && process.env.SWAP_AMOUNT_RAW) {
    if (direction === 'SHORT') {
      console.warn(
        `[${strat.id}] Skipping live Jupiter swap for SHORT: spot swaps do not open leveraged short positions.`
      );
      return;
    }
    try {
      const result = await executeJupiterSwapV2({
        inputMint: process.env.INPUT_MINT,
        outputMint: process.env.OUTPUT_MINT,
        amountRaw: process.env.SWAP_AMOUNT_RAW
      });
      console.log(`[${strat.id}] Jupiter swap executed:`, JSON.stringify(result));
    } catch (err) {
      console.error(`[${strat.id}] Jupiter swap failed:`, err.message);
    }
  }
}
function closeStrategyPosition(strat, exitPrice, reason) {
  const pos = strat.position;
  if (!strat.isPositionOpen || !pos) return;

  const rawMovePct =
    pos.type === 'LONG'
      ? (exitPrice - pos.entryPrice) / pos.entryPrice
      : (pos.entryPrice - exitPrice) / pos.entryPrice;
  const leveragedPnlPct = rawMovePct * strat.leverage * 100;

  strat.stats.totalTrades += 1;
  if (leveragedPnlPct > 0) strat.stats.wins += 1;
  strat.stats.totalPnlPct = Number((strat.stats.totalPnlPct + leveragedPnlPct).toFixed(2));

  console.log(
    `[${strat.id}] Closed ${pos.type} (${reason}) | Entry: $${pos.entryPrice} | Exit: $${exitPrice} | PnL: ${leveragedPnlPct.toFixed(2)}%`
  );

  strat.isPositionOpen = false;
  strat.position = null;
}

function evaluateTrailingStops(currentPrice) {
  let changed = false;

  for (const strat of activeStrategies) {
    if (!strat.isPositionOpen || !strat.position) continue;
    const pos = strat.position;

    if (pos.type === 'LONG') {
      pos.highestPriceSeen = Math.max(pos.highestPriceSeen, currentPrice);
      const gainRatio = (pos.highestPriceSeen - pos.entryPrice) / pos.entryPrice;
      const leveragedGainPct = gainRatio * strat.leverage;

      if (leveragedGainPct >= strat.trailActivationPct) {
        const lockRatio = Math.max(0, (leveragedGainPct - strat.trailLockOffsetPct) / strat.leverage);
        const candidateStop = pos.entryPrice * (1 + lockRatio);
        if (candidateStop > pos.currentStopLoss) {
          pos.currentStopLoss = candidateStop;
          changed = true;
        }
      }

      if (currentPrice <= pos.currentStopLoss) {
        closeStrategyPosition(strat, currentPrice, 'TRAILING_OR_INITIAL_STOP');
        changed = true;
      }
    } else {
      pos.lowestPriceSeen = Math.min(pos.lowestPriceSeen, currentPrice);
      const gainRatio = (pos.entryPrice - pos.lowestPriceSeen) / pos.entryPrice;
      const leveragedGainPct = gainRatio * strat.leverage;

      if (leveragedGainPct >= strat.trailActivationPct) {
        const lockRatio = Math.max(0, (leveragedGainPct - strat.trailLockOffsetPct) / strat.leverage);
        const candidateStop = pos.entryPrice * (1 - lockRatio);
        if (candidateStop < pos.currentStopLoss) {
          pos.currentStopLoss = candidateStop;
          changed = true;
        }
      }

      if (currentPrice >= pos.currentStopLoss) {
        closeStrategyPosition(strat, currentPrice, 'TRAILING_OR_INITIAL_STOP');
        changed = true;
      }
    }
  }

  return changed;
}

function normalizeAction(rawAction) {
  if (typeof rawAction !== 'string') return null;
  const upper = rawAction.trim().toUpperCase();
  if (['BUY', 'LONG', 'ENTER_LONG'].includes(upper)) return 'BUY';
  if (['SELL', 'SHORT', 'ENTER_SHORT'].includes(upper)) return 'SELL';
  if (['CLOSE', 'EXIT', 'FLAT'].includes(upper)) return 'CLOSE';
  return null;
}

app.get('/health', async (_req, res) => {
  try {
    const slot = await connection.getSlot();
    res.json({
      ok: true,
      slot,
      liveSwapEnabled: LIVE_SWAP_ENABLED,
      stateFile: STATE_FILE,
      strategies: activeStrategies.map((s) => ({
        id: s.id,
        isPositionOpen: s.isPositionOpen,
        stats: s.stats
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/webhook', requireWebhookAuth, async (req, res) => {
  const price = parsePositivePrice(req.body?.price);
  const action = normalizeAction(req.body?.action);

  if (!price) {
    return res.status(400).json({ error: 'Valid positive numeric price is required' });
  }

  let stateDirty = evaluateTrailingStops(price);

  if (action === 'BUY') {
    signalState.consecutiveBuyCount += 1;
    signalState.consecutiveSellCount = 0;
    stateDirty = true;

    for (const strat of activeStrategies) {
      if (strat.isPositionOpen && strat.position?.type === 'SHORT') {
        closeStrategyPosition(strat, price, 'REVERSAL_TO_BUY');
      }
      if (!strat.isPositionOpen) {
        await openStrategyPosition(strat, 'LONG', price);
      }
    }
  } else if (action === 'SELL') {
    signalState.consecutiveSellCount += 1;
    signalState.consecutiveBuyCount = 0;
    stateDirty = true;

    for (const strat of activeStrategies) {
      if (strat.isPositionOpen && strat.position?.type === 'LONG') {
        closeStrategyPosition(strat, price, 'REVERSAL_TO_SELL');
      }
      if (!strat.isPositionOpen) {
        await openStrategyPosition(strat, 'SHORT', price);
      }
    }
  } else if (action === 'CLOSE') {
    for (const strat of activeStrategies) {
      if (strat.isPositionOpen) {
        closeStrategyPosition(strat, price, 'WEBHOOK_CLOSE');
        stateDirty = true;
      }
    }
  } else if (action !== null) {
    return res.status(400).json({ error: 'Unsupported action' });
  }

  if (stateDirty) saveState();

  return res.json({
    ok: true,
    price,
    action: action || 'TICK_ONLY',
    signalState,
    activeStrategies
  });
});

app.post('/reset', requireWebhookAuth, (_req, res) => {
  signalState = { consecutiveBuyCount: 0, consecutiveSellCount: 0 };
  activeStrategies = structuredClone(DEFAULT_STRATEGIES);
  saveState();
  res.json({ ok: true, signalState, activeStrategies });
});

loadState();

app.listen(PORT, () => {
  console.log(`[Bot] Listening on port ${PORT} | LiveSwap: ${LIVE_SWAP_ENABLED}`);
});
