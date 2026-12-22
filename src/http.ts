import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export interface AuthUser { id: string; role: Role }
export interface AuthRequest extends Request { user?: AuthUser }

const secret = process.env.JWT_SECRET ?? "development-only-change-me";
export function signToken(user: AuthUser): string {
  return jwt.sign(user, secret, { expiresIn: "12h" });
}

export function authenticate(req: AuthRequest, res: Response, next: NextFunction): void {
  const header = req.header("authorization");
  const queryToken = typeof req.query.token === "string" ? req.query.token : undefined;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : queryToken;
  if (!token) {
    res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "A bearer token is required." } });
    return;
  }
  try {
    req.user = jwt.verify(token, secret) as AuthUser;
    next();
  } catch {
    res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "The token is invalid or expired." } });
  }
}

export function requireRoles(...roles: Role[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user || !roles.includes(req.user.role)) {
      res.status(403).json({ error: { code: "FORBIDDEN", message: "You do not have permission for this action." } });
      return;
    }
    next();
  };
}

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (error instanceof SyntaxError && "status" in error && error.status === 400) {
    res.status(400).json({ error: { code: "INVALID_JSON", message: "The request body must be valid JSON." } });
    return;
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof Error && error.name === "ZodError") {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: error.message } });
    return;
  }
  console.error(error);
  res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." } });
}
