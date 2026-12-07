import { Router } from "express";
import {
  createBacktest,
  getBacktest,
  listBacktests,
} from "../controllers/research.controller.js";
import { authenticate } from "../middleware/authenticate.js";
import { backtestLimiter } from "../middleware/rateLimit.js";

const router = Router();

router.use(authenticate);
router.get("/backtests", listBacktests);
router.post("/backtests", backtestLimiter, createBacktest);
router.get("/backtests/:backtestId", getBacktest);

export default router;
