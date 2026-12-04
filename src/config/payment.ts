// SalonBook — payment method catalogue and runtime availability.
//
// The internal simulator remains restricted to a dedicated non-production TEST
// database. Real Stripe Checkout is only available when a valid test key (or an
// explicitly opted-in live key) is configured. bKash and Nagad adapters are
// configured but intentionally report that provider approval/integration is
// still required instead of pretending a payment succeeded.

import crypto from "node:crypto";
import mongoose from "mongoose";
import { getServerConfig, type ServerConfig } from "./env";

export const PAYMENT_METHOD_IDS = [
    "stripe",
    "bkash",
    "nagad",
    "stripe_demo",
    "bkash_demo",
    "nagad_demo",
    "pay_at_salon",
] as const;

export type PaymentMethodId = (typeof PAYMENT_METHOD_IDS)[number];

export const TEST_PAYMENT_DATABASE_NAME = "nf_signature_salon_test";
const SIMULATOR_DATABASE_NAMES = new Set([TEST_PAYMENT_DATABASE_NAME, "test"]);

export const SIMULATED_PAYMENT_METHOD_IDS = [
    "stripe_demo",
    "bkash_demo",
    "nagad_demo",
] as const satisfies readonly PaymentMethodId[];

export interface PaymentMethodDefinition {
    id: PaymentMethodId;
    label: string;
    provider: "internal_simulator" | "salon_cash" | "stripe" | "bkash" | "nagad";
    requiresSimulation: boolean;
    mode: "real" | "simulated" | "cash";
}

export const PAYMENT_METHODS: readonly PaymentMethodDefinition[] = [
    {
        id: "stripe",
        label: "Card via Stripe",
        provider: "stripe",
        requiresSimulation: false,
        mode: "real",
    },
    {
        id: "bkash",
        label: "bKash",
        provider: "bkash",
        requiresSimulation: false,
        mode: "real",
    },
    {
        id: "nagad",
        label: "Nagad",
        provider: "nagad",
        requiresSimulation: false,
        mode: "real",
    },
    {
        id: "stripe_demo",
        label: "Stripe Demo",
        provider: "internal_simulator",
        requiresSimulation: true,
        mode: "simulated",
    },
    {
        id: "bkash_demo",
        label: "bKash Demo",
        provider: "internal_simulator",
        requiresSimulation: true,
        mode: "simulated",
    },
    {
        id: "nagad_demo",
        label: "Nagad Demo",
        provider: "internal_simulator",
        requiresSimulation: true,
        mode: "simulated",
    },
    {
        id: "pay_at_salon",
        label: "Pay at Salon",
        provider: "salon_cash",
        requiresSimulation: false,
        mode: "cash",
    },
] as const;

export type PaymentCurrency = "USD" | "BDT";

export interface PaymentRuntimeConfig {
    enabled: boolean;
    environment: "TEST";
    simulatorEnabled: boolean;
    exchangeRate: number;
    currency: PaymentCurrency;
    amountBasis: "service_price";
    reason: string | null;
}

export interface PaymentMethodAvailability {
    id: PaymentMethodId;
    label: string;
    provider: PaymentMethodDefinition["provider"];
    mode: PaymentMethodDefinition["mode"];
    requiresSimulation: boolean;
    available: boolean;
    reason: string | null;
    simulated: boolean;
    environment: "TEST" | "LIVE";
    currency: PaymentCurrency;
}

export interface PaymentMethodsPayload {
    enabled: boolean;
    environment: "TEST" | "LIVE";
    currency: PaymentCurrency;
    exchangeRate: number;
    amount: number | null;
    amountBasis: "service_price";
    simulated: boolean;
    methods: PaymentMethodAvailability[];
    reason: string | null;
}

export interface ResolvedBookingAmounts {
    usd: number;
    bdt: number;
    exchangeRate: number;
}

export interface ComputedMethodCharge {
    currency: PaymentCurrency;
    amount: number;
    baseAmountUsd: number;
    exchangeRate: number;
    amountBasis: "service_price" | "converted_bdt";
}

export const DEFAULT_USD_TO_BDT_RATE = 120;
const DEFAULT_DEMO_VERIFICATION_CODE = "NF-DEMO-2026";

export function getUsdToBdtRate(): number {
    const raw = process.env.PAYMENT_USD_TO_BDT_RATE?.trim();
    if (!raw) return DEFAULT_USD_TO_BDT_RATE;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value > 100_000) {
        return DEFAULT_USD_TO_BDT_RATE;
    }
    return Math.round(value * 100) / 100;
}

export function getDemoVerificationCode(): string {
    const configured = process.env.PAYMENT_DEMO_VERIFICATION_CODE?.trim();
    return configured || DEFAULT_DEMO_VERIFICATION_CODE;
}

export function verifyDemoVerificationCode(submitted: unknown): boolean {
    if (typeof submitted !== "string") return false;
    const normalizedSubmitted = submitted.trim();
    if (!normalizedSubmitted || normalizedSubmitted.length > 64) return false;
    const expected = getDemoVerificationCode();
    const submittedHash = crypto.createHash("sha256").update(normalizedSubmitted).digest();
    const expectedHash = crypto.createHash("sha256").update(expected).digest();
    return crypto.timingSafeEqual(submittedHash, expectedHash);
}

function roundUsd(value: number): number {
    return Math.round(value * 100) / 100;
}

function extractPositiveNumber(text: string): number | null {
    const match = text.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
    if (!match) return null;
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function resolveBookingAmounts(input: {
    price?: string | undefined;
    priceAmount?: number | undefined;
    exchangeRate?: number | undefined;
}): ResolvedBookingAmounts | null {
    const exchangeRate = input.exchangeRate ?? getUsdToBdtRate();
    const priceText = typeof input.price === "string" ? input.price.trim() : "";

    if (priceText) {
        const numeric = extractPositiveNumber(priceText);
        if (numeric !== null) {
            if (/৳|bdt|tk/i.test(priceText)) {
                const bdt = Math.max(1, Math.round(numeric));
                const usd = Math.max(0.01, roundUsd(bdt / exchangeRate));
                return { usd, bdt, exchangeRate };
            }
            const usd = Math.max(0.01, roundUsd(numeric));
            const bdt = Math.max(1, Math.round(usd * exchangeRate));
            return { usd, bdt, exchangeRate };
        }
    }

    if (
        typeof input.priceAmount === "number" &&
        Number.isFinite(input.priceAmount) &&
        input.priceAmount > 0
    ) {
        const bdt = Math.max(1, Math.round(input.priceAmount));
        const usd = Math.max(0.01, roundUsd(bdt / exchangeRate));
        return { usd, bdt, exchangeRate };
    }

    return null;
}

export function methodCurrencyFor(method: PaymentMethodId): PaymentCurrency {
    return method === "stripe" || method === "stripe_demo" ? "USD" : "BDT";
}

export function computeMethodCharge(
    method: PaymentMethodId,
    amounts: ResolvedBookingAmounts,
): ComputedMethodCharge {
    const currency = methodCurrencyFor(method);
    if (currency === "USD") {
        return {
            currency: "USD",
            amount: amounts.usd,
            baseAmountUsd: amounts.usd,
            exchangeRate: amounts.exchangeRate,
            amountBasis: "service_price",
        };
    }
    return {
        currency: "BDT",
        amount: amounts.bdt,
        baseAmountUsd: amounts.usd,
        exchangeRate: amounts.exchangeRate,
        amountBasis: "converted_bdt",
    };
}

export function getPaymentConfig(
    databaseName: string = mongoose.connection.name,
): PaymentRuntimeConfig {
    const nodeEnv = process.env.NODE_ENV?.trim() || "development";
    const paymentEnv = process.env.PAYMENT_ENV?.trim().toUpperCase() || "";
    const simulatorEnabled =
        process.env.PAYMENT_SIMULATOR_ENABLED?.trim().toLowerCase() === "true";
    const exchangeRate = getUsdToBdtRate();

    if (nodeEnv === "production") {
        return {
            enabled: false,
            environment: "TEST",
            simulatorEnabled,
            exchangeRate,
            currency: "BDT",
            amountBasis: "service_price",
            reason: "disabled_in_production",
        };
    }
    if (!SIMULATOR_DATABASE_NAMES.has(databaseName)) {
        return {
            enabled: false,
            environment: "TEST",
            simulatorEnabled,
            exchangeRate,
            currency: "BDT",
            amountBasis: "service_price",
            reason: "not_test_database",
        };
    }
    if (paymentEnv !== "TEST") {
        return {
            enabled: false,
            environment: "TEST",
            simulatorEnabled,
            exchangeRate,
            currency: "BDT",
            amountBasis: "service_price",
            reason: "payment_env_not_test",
        };
    }
    if (!simulatorEnabled) {
        return {
            enabled: false,
            environment: "TEST",
            simulatorEnabled,
            exchangeRate,
            currency: "BDT",
            amountBasis: "service_price",
            reason: "simulator_disabled",
        };
    }

    return {
        enabled: true,
        environment: "TEST",
        simulatorEnabled,
        exchangeRate,
        currency: "BDT",
        amountBasis: "service_price",
        reason: null,
    };
}

function loadValidatedConfig(): ServerConfig | undefined {
    try {
        return getServerConfig();
    } catch {
        return undefined;
    }
}

function isSandboxProviderEnvironment(databaseName: string): boolean {
    return (
        (process.env.NODE_ENV ?? "development") !== "production" &&
        (process.env.PAYMENT_ENV ?? "").toUpperCase() === "TEST" &&
        databaseName === TEST_PAYMENT_DATABASE_NAME
    );
}

function rawStripeMode(): "TEST" | "LIVE" | null {
    const key = process.env.STRIPE_SECRET_KEY?.trim();
    if (!key) return null;
    if (key.startsWith("sk_test_")) return "TEST";
    if (key.startsWith("sk_live_")) return "LIVE";
    return null;
}

export function getPaymentMethodAvailability(
    databaseName: string = mongoose.connection.name,
): PaymentMethodAvailability[] {
    const simulator = getPaymentConfig(databaseName);
    const serverConfig = loadValidatedConfig();
    const stripeMode = serverConfig?.stripe?.mode ?? rawStripeMode();

    const unavailableReason = (method: PaymentMethodDefinition): string | null => {
        if (method.mode === "simulated") {
            if (simulator.enabled) return null;
            return simulator.reason ?? "simulator_disabled";
        }
        if (method.mode === "cash") {
            return simulator.enabled
                ? null
                : (simulator.reason ?? "simulator_disabled");
        }
        if (method.id === "stripe") {
            if (serverConfig?.stripe) {
                return serverConfig.stripe.mode === "TEST"
                    ? null
                    : "stripe_live_payments_not_enabled";
            }
            if (rawStripeMode() === "LIVE") return "stripe_live_payments_not_enabled";
            if (rawStripeMode()) return "stripe_configuration_incomplete";
            return "stripe_not_configured";
        }
        if (method.id === "bkash") {
            if (!serverConfig?.bkash) return "bkash_not_configured";
            return isSandboxProviderEnvironment(databaseName)
                ? null
                : "bkash_sandbox_only";
        }
        if (method.id === "nagad") {
            return serverConfig?.nagad && isSandboxProviderEnvironment(databaseName)
                ? "nagad_sandbox_credentials_required"
                : serverConfig?.nagad
                  ? "nagad_sandbox_only"
                  : "nagad_not_configured";
        }
        return "payment_method_unavailable";
    };

    return PAYMENT_METHODS.map((method) => {
        const reason = unavailableReason(method);
        return {
            id: method.id,
            label: method.label,
            provider: method.provider,
            mode: method.mode,
            requiresSimulation: method.requiresSimulation,
            available: reason === null,
            reason,
            simulated: method.mode === "simulated",
            environment:
                method.mode === "real" && stripeMode === "LIVE" ? "LIVE" : "TEST",
            currency: methodCurrencyFor(method.id),
        };
    });
}

export function isPaymentMethodId(value: unknown): value is PaymentMethodId {
    return (
        typeof value === "string" &&
        (PAYMENT_METHOD_IDS as readonly string[]).includes(value)
    );
}

export function getPaymentMethodDefinition(
    id: PaymentMethodId,
): PaymentMethodDefinition {
    const method = PAYMENT_METHODS.find((candidate) => candidate.id === id);
    if (!method) {
        throw new Error("Unknown payment method.");
    }
    return method;
}

export function isSimulatedPaymentMethod(id: PaymentMethodId): boolean {
    return (SIMULATED_PAYMENT_METHOD_IDS as readonly string[]).includes(id);
}

export function getPaymentMethodsPayload(
    databaseName: string = mongoose.connection.name,
): PaymentMethodsPayload {
    const simulator = getPaymentConfig(databaseName);
    const methods = getPaymentMethodAvailability(databaseName);
    const availableMethods = methods.filter((method) => method.available);
    const environment = methods.some(
        (method) => method.id === "stripe" && method.environment === "LIVE",
    )
        ? "LIVE"
        : "TEST";
    const reason =
        availableMethods.length > 0
            ? null
            : methods.find((method) => method.reason)?.reason ??
              simulator.reason ??
              "no_payment_methods_available";

    return {
        enabled: availableMethods.length > 0,
        environment,
        currency: "BDT",
        exchangeRate: simulator.exchangeRate,
        amount: null,
        amountBasis: "service_price",
        simulated:
            availableMethods.length > 0 &&
            availableMethods.every((method) => method.simulated),
        methods,
        reason,
    };
}
