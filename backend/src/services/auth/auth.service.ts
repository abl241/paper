import { EMAIL_PATTERN, PASSWORD_MIN_LENGTH, USERNAME_PATTERN } from "@paper/shared";
import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import jwt, { type SignOptions } from "jsonwebtoken";
import { isUniqueViolation, withTransaction } from "../../config/database.js";
import { config } from "../../config/index.js";
import {
  createUser,
  deleteDemoUsersCreatedBefore,
  findUserByEmail,
  findUserById,
  findUserByUsername,
} from "../../models/user.model.js";
import { AppError } from "../../types/api.js";
import { portfolioService } from "../portfolio/portfolio.service.js";
import { settingsService } from "../settings/settings.service.js";
import { strategyService } from "../strategy/strategy.service.js";
import { STRATEGY_TEMPLATES } from "../strategy/templates.js";
import { seedDemoAccount } from "./demoSeed.js";
import { logger } from "../../utils/logger.js";
import type {
  AuthResponse,
  AuthTokenPayload,
  LoginInput,
  PublicUser,
  RegisterInput,
  User,
} from "../../types/auth.js";


function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    emailVerified: user.emailVerified,
    isDemo: user.isDemo,
    createdAt: user.createdAt.toISOString(),
  };
}

function validateRegisterInput(input: RegisterInput): void {
  if (!USERNAME_PATTERN.test(input.username)) {
    throw new AppError(
      "Username must be 3-50 characters and contain only letters, numbers, or underscores",
      400,
      "INVALID_USERNAME",
    );
  }

  if (!EMAIL_PATTERN.test(input.email)) {
    throw new AppError("Invalid email address", 400, "INVALID_EMAIL");
  }

  if (typeof input.password !== "string" || input.password.length < PASSWORD_MIN_LENGTH) {
    throw new AppError(
      `Password must be at least ${PASSWORD_MIN_LENGTH} characters`,
      400,
      "INVALID_PASSWORD",
    );
  }
}

function createToken(user: User, expiresIn = config.jwtExpiresIn): string {
  const payload: AuthTokenPayload = {
    sub: user.id,
    username: user.username,
    email: user.email,
  };

  return jwt.sign(payload, config.jwtSecret, {
    expiresIn: expiresIn as SignOptions["expiresIn"],
  });
}

export class AuthService {
  async register(input: RegisterInput): Promise<AuthResponse> {
    validateRegisterInput(input);

    const email = input.email.toLowerCase();
    const username = input.username.toLowerCase();

    if (await findUserByEmail(email)) {
      throw new AppError("Email is already registered", 409, "EMAIL_EXISTS");
    }

    if (await findUserByUsername(username)) {
      throw new AppError("Username is already taken", 409, "USERNAME_EXISTS");
    }

    const passwordHash = await bcrypt.hash(input.password, 12);
    // User, default portfolio and settings land together or not at all. The checks above
    // are a fast path; the unique constraints decide races between concurrent sign-ups.
    let user: User;
    try {
      user = await withTransaction(async (client) => {
        const created = await createUser({ username, email, passwordHash }, client);
        await portfolioService.ensureDefaultPortfolio(created.id, client);
        await settingsService.initialize(created.id, client);
        return created;
      });
    } catch (error) {
      if (isUniqueViolation(error, "users_email_key")) {
        throw new AppError("Email is already registered", 409, "EMAIL_EXISTS");
      }
      if (isUniqueViolation(error, "users_username_key")) {
        throw new AppError("Username is already taken", 409, "USERNAME_EXISTS");
      }
      throw error;
    }

    return {
      token: createToken(user),
      user: toPublicUser(user),
    };
  }

  /**
   * A throwaway account for visitors who want to look around without signing up:
   * the normal default portfolio and settings, every strategy template, and
 * two weeks of seeded activity (see demoSeed.ts).
   * Nobody knows its password; the token lives as long as the account does.
   */
  async createDemoAccount(): Promise<AuthResponse> {
    if (!config.demoEnabled) {
      throw new AppError("Demo accounts are disabled", 404, "DEMO_DISABLED");
    }
    await this.deleteExpiredDemoAccounts();

    const suffix = randomBytes(6).toString("hex");
    const username = `demo_${suffix}`;
    const passwordHash = await bcrypt.hash(randomBytes(24).toString("hex"), 10);
    const user = await withTransaction(async (client) => {
      const created = await createUser(
        { username, email: `${username}@demo.invalid`, passwordHash, isDemo: true },
        client,
      );
      await portfolioService.ensureDefaultPortfolio(created.id, client);
      await settingsService.initialize(created.id, client);
      return created;
    });

    const strategies = [];
    for (const template of STRATEGY_TEMPLATES) {
      const created = await strategyService.createStrategy(user.id, { templateId: template.id });
      const { strategy } = await strategyService.validateStrategy(user.id, created.id);
      strategies.push(strategy);
    }
    await seedDemoAccount(user.id, strategies);

    return {
      token: createToken(user, `${config.demoTtlHours}h`),
      user: toPublicUser(user),
    };
  }

  /** Delete demo accounts older than the TTL. Runs at startup and before each new demo. */
  async deleteExpiredDemoAccounts(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - config.demoTtlHours * 60 * 60 * 1000);
    const deleted = await deleteDemoUsersCreatedBefore(cutoff);
    if (deleted > 0) {
      logger.info("auth", "deleted expired demo accounts", { deleted });
    }
    return deleted;
  }

  async login(input: LoginInput): Promise<AuthResponse> {
    const email = input.email.toLowerCase().trim();
    const user = await findUserByEmail(email);

    if (!user || user.isDemo) {
      throw new AppError("Invalid email or password", 401, "INVALID_CREDENTIALS");
    }

    const passwordMatches = await bcrypt.compare(input.password, user.passwordHash);
    if (!passwordMatches) {
      throw new AppError("Invalid email or password", 401, "INVALID_CREDENTIALS");
    }

    return {
      token: createToken(user),
      user: toPublicUser(user),
    };
  }

  async getUserById(id: string): Promise<PublicUser | null> {
    const user = await findUserById(id);
    return user ? toPublicUser(user) : null;
  }

  verifyToken(token: string): AuthTokenPayload {
    try {
      return jwt.verify(token, config.jwtSecret) as AuthTokenPayload;
    } catch {
      throw new AppError("Invalid or expired token", 401, "INVALID_TOKEN");
    }
  }
}

export const authService = new AuthService();
