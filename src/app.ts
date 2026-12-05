import express, { type Request, type Response } from "express";
import cors from "cors";
import type { ServerConfig } from "./config/env";
import { UPLOAD_ROOT } from "./middleware/upload";
import authRoutes from "./routes/authRoutes";
import serviceRoutes from "./routes/serviceRoutes";
import appointmentRoutes from "./routes/appointmentRoutes";
import customerRoutes from "./routes/customerRoutes";
import paymentRoutes from "./routes/paymentRoutes";
import stripeSessionRoutes, { stripeWebhook } from "./routes/stripeRoutes";
import bkashRoutes from "./routes/bkashRoutes";
import adminRoutes from "./routes/adminRoutes";

function isLocalDevelopmentOrigin(origin: string): boolean {
    try {
        const parsed = new URL(origin);
        return (
            (parsed.hostname === "localhost" ||
                parsed.hostname === "127.0.0.1") &&
            (parsed.protocol === "http:" || parsed.protocol === "https:")
        );
    } catch {
        return false;
    }
}

export default function createApp(config: ServerConfig) {
    const app = express();

    app.use(
        cors({
            origin: (origin, callback) => {
                const allowed =
                    !origin ||
                    origin === config.clientOrigin ||
                    (config.nodeEnv !== "production" &&
                        isLocalDevelopmentOrigin(origin));

                callback(null, allowed);
            },
        }),
    );

    app.disable("x-powered-by");

    // Stripe webhook requires the raw request body for signature verification.
    // It must be mounted before express.json() so the body stays unparsed.
    app.use(
        "/api/payments/stripe/webhook",
        express.raw({ type: "*/*" }),
        stripeWebhook,
    );

    app.use(express.json({ limit: "16kb" }));
    app.use(express.urlencoded({ extended: false, limit: "16kb" }));

    app.use("/api/payments/stripe", stripeSessionRoutes);
    app.use("/api/payments/bkash", bkashRoutes);

    app.use(
        "/uploads",
        express.static(UPLOAD_ROOT, {
            index: false,
            maxAge: "1d",
        }),
    );

    app.get("/", (_req: Request, res: Response) => {
        res.status(200).json({
            success: true,
            message: "NF Signature Salon API is running!",
            environment: config.nodeEnv,
        });
    });

    app.use("/api/auth", authRoutes);
    app.use("/api/services", serviceRoutes);
    app.use("/api/appointments", appointmentRoutes);
    app.use("/api/customers", customerRoutes);
    app.use("/api/payments", paymentRoutes);
    app.use("/api/admin", adminRoutes);

    app.use((_req: Request, res: Response) => {
        res.status(404).json({
            success: false,
            message: "API route not found",
        });
    });

    app.use(
        (
            error: unknown,
            _req: Request,
            res: Response,
            next: (error?: unknown) => void,
        ) => {
            if (res.headersSent) {
                next(error);
                return;
            }

            const status =
                typeof error === "object" &&
                error !== null &&
                "status" in error &&
                typeof error.status === "number"
                    ? error.status
                    : 500;

            console.error("Unhandled API error.", {
                errorName:
                    error instanceof Error ? error.name : "UnknownError",
                status,
            });

            res.status(status).json({
                success: false,
                message:
                    status >= 500
                        ? "An unexpected server error occurred."
                        : "Invalid request.",
            });
        },
    );

    return app;
}
