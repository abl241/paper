import { Router } from "express";
import { createDemo, login, me, register } from "../controllers/auth.controller.js";
import { authenticate } from "../middleware/authenticate.js";
import { loginLimiter, signupLimiter } from "../middleware/rateLimit.js";

const router = Router();

router.post("/register", signupLimiter, register);
router.post("/login", loginLimiter, login);
router.post("/demo", signupLimiter, createDemo);
router.get("/me", authenticate, me);

export default router;
