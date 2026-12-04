// Non-database TEST payment rule checks.
// Run with: npx tsx scripts/test-payment-state.ts

import assert from "node:assert/strict";
import {
    computeMethodCharge,
    getPaymentConfig,
    getPaymentMethodsPayload,
    isPaymentMethodId,
    resolveBookingAmounts,
    verifyDemoVerificationCode,
} from "../src/config/payment";
import {
    appointmentPaymentStatusForTransaction,
    canSimulateTransaction,
    isActivePaymentStatus,
    isSettledPaymentStatus,
    isTerminalPaymentStatus,
} from "../src/lib/paymentState";

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(vars)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return fn();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

// Payment methods are clearly labelled TEST/demo methods.
assert.equal(isPaymentMethodId("stripe_demo"), true);
assert.equal(isPaymentMethodId("bkash_demo"), true);
assert.equal(isPaymentMethodId("nagad_demo"), true);
assert.equal(isPaymentMethodId("pay_at_salon"), true);
assert.equal(isPaymentMethodId("stripe"), true);
assert.equal(isPaymentMethodId("bkash"), true);
assert.equal(isPaymentMethodId("nagad"), true);
assert.equal(isPaymentMethodId("cash"), false);
assert.equal(isPaymentMethodId(""), false);

// Simulator is enabled when explicitly enabled in TEST non-production.
withEnv(
    {
        NODE_ENV: "development",
        PAYMENT_ENV: "TEST",
        PAYMENT_SIMULATOR_ENABLED: "true",
        PAYMENT_USD_TO_BDT_RATE: "120",
        PAYMENT_DEMO_VERIFICATION_CODE: "NF-DEMO-2026",
    },
    () => {
        const config = getPaymentConfig("nf_signature_salon_test");
        assert.equal(config.enabled, true);
        assert.equal(config.exchangeRate, 120);
        assert.equal(config.amountBasis, "service_price");
        const payload = getPaymentMethodsPayload("nf_signature_salon_test");
        assert.equal(payload.enabled, true);
        assert.equal(payload.environment, "TEST");
        assert.equal(payload.exchangeRate, 120);
        assert.equal(payload.methods.length, 7);
        const available = payload.methods.filter((method) => method.available);
        assert.equal(available.length, 4);
        assert.equal(
            available.find((method) => method.id === "stripe_demo")?.currency,
            "USD",
        );
        assert.equal(
            available.find((method) => method.id === "bkash_demo")?.currency,
            "BDT",
        );
        assert.equal(
            available.find((method) => method.id === "nagad_demo")?.currency,
            "BDT",
        );
        assert.equal(
            available
                .filter((method) => method.id.endsWith("_demo"))
                .every((method) => method.simulated && method.environment === "TEST"),
            true,
        );
        assert.equal(
            available.find((method) => method.id === "pay_at_salon")?.mode,
            "cash",
        );
        assert.equal(payload.methods.some((m) => m.requiresSimulation), true);

        const amounts = resolveBookingAmounts({ price: "$15" });
        assert.deepEqual(amounts, { usd: 15, bdt: 1800, exchangeRate: 120 });
        assert.deepEqual(computeMethodCharge("stripe_demo", amounts!), {
            currency: "USD",
            amount: 15,
            baseAmountUsd: 15,
            exchangeRate: 120,
            amountBasis: "service_price",
        });
        assert.deepEqual(computeMethodCharge("bkash_demo", amounts!), {
            currency: "BDT",
            amount: 1800,
            baseAmountUsd: 15,
            exchangeRate: 120,
            amountBasis: "converted_bdt",
        });
        assert.deepEqual(computeMethodCharge("nagad_demo", amounts!), {
            currency: "BDT",
            amount: 1800,
            baseAmountUsd: 15,
            exchangeRate: 120,
            amountBasis: "converted_bdt",
        });

        assert.equal(verifyDemoVerificationCode("NF-DEMO-2026"), true);
        assert.equal(verifyDemoVerificationCode("wrong-code"), false);
        assert.equal(verifyDemoVerificationCode(""), false);
    },
);

withEnv(
    {
        NODE_ENV: "production",
        PAYMENT_ENV: "TEST",
        PAYMENT_SIMULATOR_ENABLED: "true",
        PAYMENT_TEST_DEMO_AMOUNT_BDT: "500",
    },
    () => {
        const config = getPaymentConfig("nf_signature_salon_test");
        assert.equal(config.enabled, false);
        assert.equal(config.reason, "disabled_in_production");
        const payload = getPaymentMethodsPayload("nf_signature_salon_test");
        assert.equal(payload.enabled, false);
        assert.equal(payload.methods.some((method) => method.available), false);
    },
);

withEnv(
    {
        NODE_ENV: "development",
        PAYMENT_ENV: "LIVE",
        PAYMENT_SIMULATOR_ENABLED: "true",
        PAYMENT_TEST_DEMO_AMOUNT_BDT: "500",
    },
    () => {
        assert.equal(getPaymentConfig("nf_signature_salon_test").enabled, false);
    },
);

withEnv(
    {
        NODE_ENV: "development",
        PAYMENT_ENV: "TEST",
        PAYMENT_SIMULATOR_ENABLED: "false",
        PAYMENT_TEST_DEMO_AMOUNT_BDT: "500",
    },
    () => {
        assert.equal(getPaymentConfig("nf_signature_salon_test").enabled, false);
    },
);

// Non-test database is always rejected for simulator.

withEnv(
    {
        NODE_ENV: "development",
        PAYMENT_ENV: "TEST",
        PAYMENT_SIMULATOR_ENABLED: "true",
        PAYMENT_TEST_DEMO_AMOUNT_BDT: "500",
    },
    () => {
        const config = getPaymentConfig("salonbook");
        assert.equal(config.enabled, false);
        assert.equal(config.reason, "not_test_database");
    },
);

// Status helpers match the approved state model.
assert.equal(isActivePaymentStatus("pending"), true);
assert.equal(isActivePaymentStatus("processing"), true);
assert.equal(isActivePaymentStatus("cash_pending"), true);
assert.equal(isActivePaymentStatus("succeeded"), false);
assert.equal(isSettledPaymentStatus("succeeded"), true);
assert.equal(isSettledPaymentStatus("cash_received"), true);
assert.equal(isTerminalPaymentStatus("failed"), true);
assert.equal(isTerminalPaymentStatus("cancelled"), true);
assert.equal(appointmentPaymentStatusForTransaction("pending"), "pending");
assert.equal(appointmentPaymentStatusForTransaction("cash_pending"), "pending");
assert.equal(appointmentPaymentStatusForTransaction("succeeded"), "paid");
assert.equal(appointmentPaymentStatusForTransaction("cash_received"), "paid");
assert.equal(appointmentPaymentStatusForTransaction("failed"), "unpaid");
assert.equal(appointmentPaymentStatusForTransaction("cancelled"), "unpaid");

// Only demo gateway transactions may be simulated; cash stays admin-confirmed.
assert.equal(
    canSimulateTransaction({
        paymentMethod: "stripe_demo",
        paymentStatus: "pending",
        environment: "TEST",
        simulated: true,
    }),
    true,
);
assert.equal(
    canSimulateTransaction({
        paymentMethod: "pay_at_salon",
        paymentStatus: "cash_pending",
        environment: "TEST",
        simulated: true,
    }),
    false,
);
assert.equal(
    canSimulateTransaction({
        paymentMethod: "bkash_demo",
        paymentStatus: "cash_pending",
        environment: "TEST",
        simulated: true,
    }),
    false,
);

console.log("payment-state checks passed");
