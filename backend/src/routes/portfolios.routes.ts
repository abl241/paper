import { Router } from "express";
import {
  adjustFunds,
  archivePortfolio,
  cancelOrder,
  createPortfolio,
  executeBuy,
  executeSell,
  getPortfolioDetail,
  getPortfolioJournal,
  getPortfolioPerformance,
  getPortfolioTrades,
  getStrategyRun,
  heartbeatStrategyRun,
  listOrders,
  listPortfolios,
  placeLimitOrder,
  resetPortfolio,
  startStrategyRun,
  stopStrategyRun,
  updatePortfolio,
} from "../controllers/portfolio.controller.js";
import { authenticate } from "../middleware/authenticate.js";

const router = Router();

router.use(authenticate);

router.get("/", listPortfolios);
router.post("/", createPortfolio);
router.get("/:id", getPortfolioDetail);
router.patch("/:id", updatePortfolio);
router.post("/:id/archive", archivePortfolio);
router.post("/:id/reset", resetPortfolio);
router.post("/:id/funds", adjustFunds);
router.get("/:id/trades", getPortfolioTrades);
router.get("/:id/performance", getPortfolioPerformance);
router.get("/:id/journal", getPortfolioJournal);
router.post("/:id/trading/buy", executeBuy);
router.post("/:id/trading/sell", executeSell);
router.get("/:id/orders", listOrders);
router.post("/:id/orders", placeLimitOrder);
router.post("/:id/orders/:orderId/cancel", cancelOrder);
router.get("/:id/strategy-run", getStrategyRun);
router.post("/:id/strategy-run", startStrategyRun);
router.post("/:id/strategy-run/stop", stopStrategyRun);
router.post("/:id/strategy-run/heartbeat", heartbeatStrategyRun);

export default router;
