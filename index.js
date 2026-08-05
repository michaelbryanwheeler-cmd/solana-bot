require('dotenv').config();
const express = require('express');
const { Connection } = require('@solana/web3.js');
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const HELIUS_RPC_URL = process.env.HELIUS_RPC_URL || "https://api.mainnet-beta.solana.com";
const connection = new Connection(HELIUS_RPC_URL, 'confirmed');

// --- STREAK TRACKERS & MULTI-STRATEGY STATE ---
let signalState = {
    consecutiveBuyCount: 0,
    consecutiveSellCount: 0
};

// Independent strategy configurations for side-by-side comparison
let activeStrategies = [
    {
        id: "Strat_A_20x",
        leverage: 20,
        initialStopPct: 0.20,
        trailActivationPct: 0.30,
        trailLockOffsetPct: 0.10,
        isPositionOpen: false,
        position: null,
        stats: { totalTrades: 0, wins: 0, totalPnlPct: 0 }
    },
    {
        id: "Strat_B_30x",
        leverage: 30,
        initialStopPct: 0.30,
        trailActivationPct: 0.40,
        trailLockOffsetPct: 0.10,
        isPositionOpen: false,
        position: null,
        stats: { totalTrades: 0, wins: 0, totalPnlPct: 0 }
    }
];

// --- EXECUTE ENTRY FOR A SPECIFIC STRATEGY ---
async function openStrategyPosition(strat, direction, currentPrice) {
    strat.isPositionOpen = true;
    
    let initialStopLoss;
    if (direction === 'LONG') {
        initialStopLoss = currentPrice * (1 - (strat.initialStopPct / strat.leverage));
    } else {
        initialStopLoss = currentPrice * (1 + (strat.initialStopPct / strat.leverage));
    }

    strat.position = {
        type: direction,
        entryPrice: currentPrice,
        highestPriceSeen: currentPrice,
        lowestPriceSeen: currentPrice,
        currentStopLoss: initialStopLoss
    };

    console.log(`[${strat.id}] Opened ${direction} | Entry: $${currentPrice} | Leverage: ${strat.leverage}x | Stop: $${initialStopLoss.toFixed(2)}`);
}

// --- CLOSE POSITION & RECORD METRICS ---
function closeStrategyPosition(strat, reason, exitPrice) {
    const pos = strat.position;
    let rawPct = pos.type === 'LONG' 
        ? (exitPrice - pos.entryPrice) / pos.entryPrice 
        : (pos.entryPrice - exitPrice) / pos.entryPrice;
    
    let leveragedPnl = rawPct * strat.leverage;

    strat.stats.totalTrades++;
    strat.stats.totalPnlPct += (leveragedPnl * 100);
    if (leveragedPnl > 0) strat.stats.wins++;

    console.log(`[${strat.id}] CLOSED (${reason}) at $${exitPrice} | Trade PnL: ${(leveragedPnl * 100).toFixed(1)}% | Cumulative PnL: ${strat.stats.totalPnlPct.toFixed(1)}%`);

    strat.isPositionOpen = false;
    strat.position = null;
}

// --- WEBHOOK ENDPOINT (Receives TradingView Alerts) ---
app.post('/webhook', async (req, res) => {
    const signal = req.body;
    const action = (signal.action || signal.signal || "").toUpperCase();
    const currentPrice = signal.price || 160.00;

    console.log(`\n[Webhook Received] Action: ${action} | Price: $${currentPrice}`);

    if (action === "BUY") {
        signalState.consecutiveBuyCount++;
        signalState.consecutiveSellCount = 0;
        console.log(`[Streak Tracker] BUY count: ${signalState.consecutiveBuyCount}/3`);

        if (signalState.consecutiveBuyCount >= 3) {
            console.log("[Trigger Met] 3x BUY streak! Evaluating all strategies for LONG entry...");
            for (let strat of activeStrategies) {
                if (!strat.isPositionOpen) {
                    await openStrategyPosition(strat, 'LONG', currentPrice);
                }
            }
            signalState.consecutiveBuyCount = 0;
        }
    } else if (action === "SELL") {
        signalState.consecutiveSellCount++;
        signalState.consecutiveBuyCount = 0;
        console.log(`[Streak Tracker] SELL count: ${signalState.consecutiveSellCount}/3`);

        if (signalState.consecutiveSellCount >= 3) {
            console.log("[Trigger Met] 3x SELL streak! Evaluating all strategies for SHORT entry...");
            for (let strat of activeStrategies) {
                if (!strat.isPositionOpen) {
                    await openStrategyPosition(strat, 'SHORT', currentPrice);
                }
            }
            signalState.consecutiveSellCount = 0;
        }
    } else {
        signalState.consecutiveBuyCount = 0;
        signalState.consecutiveSellCount = 0;
    }

    res.status(200).json({ status: "processed", streaks: signalState });
});

// --- PRICE TICK SIMULATOR / UPDATER ---
app.post('/simulate-price', async (req, res) => {
    const { currentPrice } = req.body;
    if (!currentPrice) return res.status(400).json({ error: "Provide currentPrice" });

    for (let strat of activeStrategies) {
        if (!strat.isPositionOpen) continue;

        const pos = strat.position;

        if (pos.type === 'LONG') {
            const priceChangePct = (currentPrice - pos.entryPrice) / pos.entryPrice;
            const leveragedPnLPct = priceChangePct * strat.leverage;

            if (currentPrice <= pos.currentStopLoss) {
                closeStrategyPosition(strat, "STOP_LOSS", currentPrice);
                continue;
            }

            if (currentPrice > pos.highestPriceSeen) {
                pos.highestPriceSeen = currentPrice;
                if (leveragedPnLPct >= strat.trailActivationPct) {
                    const targetLocked = leveragedPnLPct - strat.trailLockOffsetPct;
                    const newStop = pos.entryPrice * (1 + (targetLocked / strat.leverage));
                    if (newStop > pos.currentStopLoss) {
                        pos.currentStopLoss = newStop;
                        console.log(`[${strat.id}] Trailing Stop Upgraded: $${pos.currentStopLoss.toFixed(2)}`);
                    }
                }
            }

        } else if (pos.type === 'SHORT') {
            const priceChangePct = (pos.entryPrice - currentPrice) / pos.entryPrice;
            const leveragedPnLPct = priceChangePct * strat.leverage;

            if (currentPrice >= pos.currentStopLoss) {
                closeStrategyPosition(strat, "STOP_LOSS", currentPrice);
                continue;
            }

            if (currentPrice < pos.lowestPriceSeen) {
                pos.lowestPriceSeen = currentPrice;
                if (leveragedPnLPct >= strat.trailActivationPct) {
                    const targetLocked = leveragedPnLPct - strat.trailLockOffsetPct;
                    const newStop = pos.entryPrice * (1 - (targetLocked / strat.leverage));
                    if (newStop < pos.currentStopLoss) {
                        pos.currentStopLoss = newStop;
                        console.log(`[${strat.id}] Trailing Stop Upgraded: $${pos.currentStopLoss.toFixed(2)}`);
                    }
                }
            }
        }
    }

    const summary = activeStrategies.map(s => ({
        id: s.id,
        isOpen: s.isPositionOpen,
        stats: s.stats
    }));

    res.status(200).json({ comparison: summary });
});

app.listen(PORT, () => {
    console.log(`Comparative multi-strategy bot running on port ${PORT}.`);
});