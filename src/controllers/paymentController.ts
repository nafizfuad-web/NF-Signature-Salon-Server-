// SalonBook — customer TEST payment endpoints.
//
// All payment methods in this phase are internal simulators. No real Stripe,
// bKash, or Nagad API is called and no real money is charged.

import crypto from "node:crypto";
import type { Response } from "express";
import mongoose, { type ClientSession, type Types } from "mongoose";
import Appointment from "../models/Appointment";
import Service from "../models/Service";
import Transaction, {
    ACTIVE_PAYMENT_STATUSES,
    type TransactionFields,
} from "../models/Transaction";
import type { AuthRequest } from "../middleware/authMiddleware";
import {
    computeMethodCharge,
    getPaymentConfig,
    getPaymentMethodsPayload,
    isPaymentMethodId,
    isSimulatedPaymentMethod,
    resolveBookingAmounts,
    verifyDemoVerificationCode,
    type PaymentMethodId,
    type ResolvedBookingAmounts,
} from "../config/payment";
import { formatAppointment, formatTransaction } from "../lib/serializers";
import {
    canSimulateTransaction,
    isPaymentStateError,
    settleTransactionFailure,
    settleTransactionSuccess,
    withPaymentTransactionIfSupported,
    type AppointmentLean,
    type TransactionLean,
} from "../lib/paymentState";
import {
    asRecord,
    isDuplicateKeyError,
    isValidObjectId,
} from "../lib/validation";

function fail(res: Response, status: number, message: string): void {
    res.status(status).json({ success: false, message });
}

function logFailure(action: string, error: unknown): void {
    console.error(action, {
        errorName: error instanceof Error ? error.name : "UnknownError",
    });
}

function handlePaymentError(res: Response, error: unknown): boolean {
    if (isPaymentStateError(error)) {
        fail(res, error.status, error.message);
        return true;
    }
    return false;
}

function requireEnabledPayment(res: Response) {
    const config = getPaymentConfig();
    if (!config.enabled) {
        fail(
            res,
            503,
            "TEST payments are disabled. Enable the simulator in a non-production TEST environment.",
        );
        return null;
    }
    return config;
}

function generateTransactionId(prefix: "NF-DEMO" | "NF-CASH"): string {
    const stamp = Date.now().toString(36).toUpperCase();
    const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
    return `${prefix}-${stamp}-${rand}`;
}

function generateInvoiceNumber(): string {
    const year = new Date().getFullYear();
    const rand = crypto.randomInt(100000, 999999);
    return `INV-NF-${year}-${rand}`;
}

async function resolveAppointmentAmounts(
    appointment: {
        service?: Types.ObjectId | unknown;
        price?: string;
        priceAmount?: number;
    },
    exchangeRate?: number,
): Promise<ResolvedBookingAmounts | null> {
    const direct = resolveBookingAmounts({
        price: appointment.price,
        priceAmount: appointment.priceAmount,
        exchangeRate,
    });
    if (direct) return direct;

    if (appointment.service) {
        const service = (await Service.findById(appointment.service)
            .select("price priceAmount")
            .lean()) as { price?: string; priceAmount?: number } | null;
        if (service) {
            return resolveBookingAmounts({
                price: service.price,
                priceAmount: service.priceAmount,
                exchangeRate,
            });
        }
    }
    return null;
}

function isPayableAppointmentStatus(status: string): boolean {
    return status === "pending" || status === "confirmed";
}

async function findActiveTransaction(appointmentId: Types.ObjectId | string) {
    return (await Transaction.findOne({
        appointment: appointmentId,
        paymentStatus: { $in: [...ACTIVE_PAYMENT_STATUSES] },
    })
        .sort({ createdAt: -1 })
        .lean()) as TransactionLean | null;
}

export async function getPaymentMethods(
    _req: AuthRequest,
    res: Response,
): Promise<void> {
    try {
        res.status(200).json({ success: true, data: getPaymentMethodsPayload() });
    } catch (error) {
        logFailure("Payment methods lookup failed.", error);
        fail(res, 500, "Unable to load payment methods right now.");
    }
}

export async function createPaymentSession(
    req: AuthRequest,
    res: Response,
): Promise<void> {
    try {
        if (!req.userId) {
            fail(res, 401, "Please sign in to continue.");
            return;
        }
        const config = requireEnabledPayment(res);
        if (!config) return;

        const appointmentId = req.params.appointmentId;
        if (!isValidObjectId(appointmentId)) {
            fail(res, 404, "We could not find that appointment.");
            return;
        }

        const body = asRecord(req.body);
        const method = body?.method;
        const rawIdempotencyKey =
            typeof body?.idempotencyKey === "string"
                ? body.idempotencyKey.trim().slice(0, 120)
                : "";
        const scopedIdempotencyKey = rawIdempotencyKey
            ? `${req.userId}:${rawIdempotencyKey}`
            : undefined;
        if (!isPaymentMethodId(method)) {
            fail(res, 400, "Select a valid TEST payment method.");
            return;
        }
        if (!isSimulatedPaymentMethod(method) && method !== "pay_at_salon") {
            fail(res, 400, "Use the provider checkout flow for this payment method.");
            return;
        }

        if (scopedIdempotencyKey) {
            const replayedByKey = (await Transaction.findOne({
                idempotencyKey: scopedIdempotencyKey,
                customer: req.userId,
            }).lean()) as TransactionLean | null;
            if (replayedByKey) {
                res.status(200).json({
                    success: true,
                    idempotentReplay: true,
                    data: formatTransaction(replayedByKey),
                });
                return;
            }
        }

        const appointment = (await Appointment.findOne({
            _id: appointmentId,
            customer: req.userId,
        }).lean()) as AppointmentLean | null;
        if (!appointment) {
            fail(res, 404, "We could not find that appointment.");
            return;
        }
        if (!isPayableAppointmentStatus(appointment.status)) {
            fail(res, 409, "Cancelled or completed appointments cannot be paid.");
            return;
        }
        if ((appointment.paymentStatus ?? "unpaid") === "paid") {
            fail(res, 409, "This appointment is already paid.");
            return;
        }

        const existingActive = await findActiveTransaction(appointment._id);
        if (existingActive) {
            if (
                existingActive.paymentStatus === "processing" ||
                existingActive.settlementState === "in_progress"
            ) {
                fail(res, 409, "A payment is already being processed for this appointment.");
                return;
            }
            if (existingActive.paymentMethod === method) {
                res.status(200).json({
                    success: true,
                    idempotentReplay: true,
                    data: formatTransaction(existingActive),
                });
                return;
            }
            if (existingActive.simulated && existingActive.paymentStatus === "pending") {
                await Transaction.updateOne(
                    {
                        _id: existingActive._id,
                        paymentStatus: "pending",
                        settlementState: "idle",
                    },
                    {
                        $set: {
                            paymentStatus: "cancelled",
                            settlementState: "committed",
                            settlementOutcome: "cancelled",
                            failureReason: "payment_method_switched",
                        },
                        $unset: { activeAppointmentId: 1 },
                    },
                );
            } else {
                res.status(200).json({
                    success: true,
                    idempotentReplay: true,
                    data: formatTransaction(existingActive),
                });
                return;
            }
        }

        const amounts = await resolveAppointmentAmounts(appointment, config.exchangeRate);
        if (!amounts) {
            fail(res, 409, "This appointment has no chargeable amount.");
            return;
        }
        const charge = computeMethodCharge(method, amounts);
        const txId = generateTransactionId(method === "pay_at_salon" ? "NF-CASH" : "NF-DEMO");
        const invoiceNumber = generateInvoiceNumber();

        const transactionData: TransactionFields = {
            transactionId: txId,
            invoiceNumber,
            appointment: appointment._id,
            customer: appointment.customer,
            ...(appointment.service ? { service: appointment.service } : {}),
            serviceTitle: appointment.serviceTitle,
            appointmentDate: appointment.date,
            appointmentTime: appointment.time,
            ...(appointment.price ? { displayPrice: appointment.price } : {}),
            amount: charge.amount,
            currency: charge.currency,
            baseAmountUsd: charge.baseAmountUsd,
            exchangeRate: charge.exchangeRate,
            amountBasis: charge.amountBasis,
            paymentMethod: method,
            provider: method === "pay_at_salon" ? "salon_cash" : "internal_simulator",
            providerReference: txId,
            ...(scopedIdempotencyKey ? { idempotencyKey: scopedIdempotencyKey } : {}),
            paymentStatus: method === "pay_at_salon" ? "cash_pending" : "pending",
            environment: "TEST",
            simulated: true,
            settlementState: "idle",
            settlementAttempts: 0,
            verificationAttempts: 0,
            activeAppointmentId: appointment._id,
        };

        const created = await withPaymentTransactionIfSupported(
            async (session: ClientSession | null) => {
                const fresh = session
                    ? ((await Appointment.findById(appointment._id)
                          .session(session)
                          .lean()) as AppointmentLean | null)
                    : appointment;
                if (!fresh || !isPayableAppointmentStatus(fresh.status)) {
                    throw new Error("appointment_not_payable");
                }
                if ((fresh.paymentStatus ?? "unpaid") === "paid") {
                    throw new Error("appointment_already_paid");
                }

                const transaction = (session
                    ? await new Transaction(transactionData).save({ session })
                    : await Transaction.create(transactionData)) as unknown as TransactionFields & {
                    _id: Types.ObjectId;
                };

                const updated = (await Appointment.findOneAndUpdate(
                    {
                        _id: appointment._id,
                        status: { $in: ["pending", "confirmed"] },
                        paymentStatus: { $ne: "paid" },
                    },
                    {
                        $set: {
                            paymentStatus: "pending",
                            paymentMethod: method,
                            latestTransactionId: transaction._id,
                        },
                        $unset: { paidAt: 1 },
                    },
                    {
                        new: true,
                        lean: true,
                        ...(session ? { session } : {}),
                    },
                )) as AppointmentLean | null;

                if (!updated) {
                    throw new Error("appointment_state_conflict");
                }

                return transaction as unknown as TransactionLean;
            },
        );

        res.status(201).json({
            success: true,
            idempotentReplay: false,
            data: formatTransaction(created),
        });
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            const appointmentId = req.params.appointmentId;
            const replay = isValidObjectId(appointmentId)
                ? await findActiveTransaction(appointmentId)
                : null;
            if (replay) {
                res.status(200).json({
                    success: true,
                    idempotentReplay: true,
                    data: formatTransaction(replay),
                });
                return;
            }
        }
        if (handlePaymentError(res, error)) return;
        if (error instanceof Error && error.message === "appointment_not_payable") {
            fail(res, 409, "Cancelled or completed appointments cannot be paid.");
            return;
        }
        if (error instanceof Error && error.message === "appointment_already_paid") {
            fail(res, 409, "This appointment is already paid.");
            return;
        }
        if (error instanceof Error && error.message === "appointment_state_conflict") {
            fail(res, 409, "The appointment payment state changed. Please try again.");
            return;
        }
        logFailure("Payment session creation failed.", error);
        fail(res, 500, "Unable to start TEST payment right now.");
    }
}

export async function getAppointmentPayment(
    req: AuthRequest,
    res: Response,
): Promise<void> {
    try {
        if (!req.userId) {
            fail(res, 401, "Please sign in to continue.");
            return;
        }
        const appointmentId = req.params.appointmentId;
        if (!isValidObjectId(appointmentId)) {
            fail(res, 404, "We could not find that appointment.");
            return;
        }
        const appointment = (await Appointment.findOne({
            _id: appointmentId,
            customer: req.userId,
        }).lean()) as AppointmentLean | null;
        if (!appointment) {
            fail(res, 404, "We could not find that appointment.");
            return;
        }
        const transaction = (await Transaction.findOne({
            appointment: appointment._id,
        })
            .sort({ createdAt: -1 })
            .lean()) as TransactionLean | null;

        const config = getPaymentConfig();
        const amounts = await resolveAppointmentAmounts(appointment, config.exchangeRate);

        res.status(200).json({
            success: true,
            data: {
                appointment: formatAppointment(appointment),
                transaction: transaction ? formatTransaction(transaction) : null,
                payment: {
                    status: appointment.paymentStatus ?? "unpaid",
                    ...(appointment.paymentMethod
                        ? { method: appointment.paymentMethod }
                        : {}),
                    ...(appointment.paidAt instanceof Date
                        ? { paidAt: appointment.paidAt.toISOString() }
                        : {}),
                },
                quote: amounts
                    ? {
                          baseAmountUsd: amounts.usd,
                          bdtAmount: amounts.bdt,
                          exchangeRate: amounts.exchangeRate,
                          methods: {
                              stripe: { currency: "USD", amount: amounts.usd },
                              bkash: { currency: "BDT", amount: amounts.bdt },
                              nagad: { currency: "BDT", amount: amounts.bdt },
                          },
                      }
                    : null,
            },
        });
    } catch (error) {
        logFailure("Appointment payment lookup failed.", error);
        fail(res, 500, "Unable to load payment status right now.");
    }
}

export async function getMyTransactions(
    req: AuthRequest,
    res: Response,
): Promise<void> {
    try {
        if (!req.userId) {
            fail(res, 401, "Please sign in to continue.");
            return;
        }
        const transactions = (await Transaction.find({ customer: req.userId })
            .sort({ createdAt: -1 })
            .limit(100)
            .lean()) as unknown as TransactionLean[];
        res.status(200).json({
            success: true,
            data: transactions.map((transaction) =>
                formatTransaction(transaction),
            ),
        });
    } catch (error) {
        logFailure("Customer transactions lookup failed.", error);
        fail(res, 500, "Unable to load payment history right now.");
    }
}

export async function verifyDemoPayment(
    req: AuthRequest,
    res: Response,
): Promise<void> {
    try {
        if (!req.userId) {
            fail(res, 401, "Please sign in to continue.");
            return;
        }
        if (!requireEnabledPayment(res)) return;

        const transactionId = req.params.transactionId;
        if (!isValidObjectId(transactionId)) {
            fail(res, 404, "We could not find that payment.");
            return;
        }

        const existing = (await Transaction.findById(transactionId).lean()) as
            | TransactionLean
            | null;
        if (!existing || String(existing.customer) !== req.userId) {
            fail(res, 404, "We could not find that payment.");
            return;
        }

        if (existing.paymentStatus === "succeeded" && existing.settlementState === "committed") {
            const appointment = (await Appointment.findById(existing.appointment).lean()) as
                | AppointmentLean
                | null;
            res.status(200).json({
                success: true,
                idempotentReplay: true,
                data: {
                    transaction: formatTransaction(existing),
                    ...(appointment ? { appointment: formatAppointment(appointment) } : {}),
                },
            });
            return;
        }

        if (!canSimulateTransaction(existing)) {
            fail(res, 409, "This demo payment session is no longer active.");
            return;
        }

        const body = asRecord(req.body);
        const submittedCode = body?.verificationCode ?? body?.code;
        if (!verifyDemoVerificationCode(submittedCode)) {
            const updatedAttempt = (await Transaction.findByIdAndUpdate(
                existing._id,
                {
                    $inc: { verificationAttempts: 1 },
                    $set: { failureReason: "invalid_demo_verification_code" },
                },
                { new: true, lean: true },
            )) as TransactionLean | null;

            res.status(422).json({
                success: false,
                code: "verification_failed",
                message:
                    "Invalid demo verification code. Please enter the authorized sandbox code and try again.",
                ...(updatedAttempt ? { data: { transaction: formatTransaction(updatedAttempt) } } : {}),
            });
            return;
        }

        await Transaction.updateOne(
            { _id: existing._id, paymentStatus: { $in: ["pending", "processing"] } },
            {
                $set: { verifiedAt: new Date() },
                $unset: { failureReason: 1 },
            },
        );

        const result = await settleTransactionSuccess({
            transactionId,
            finalStatus: "succeeded",
            requireMethod: existing.paymentMethod as PaymentMethodId,
            allowedActiveStatuses: ["pending", "processing"],
        });

        res.status(200).json({
            success: true,
            idempotentReplay: result.idempotentReplay,
            data: {
                transaction: formatTransaction(result.transaction),
                appointment: formatAppointment(result.appointment),
            },
        });
    } catch (error) {
        if (handlePaymentError(res, error)) return;
        logFailure("Demo payment verification failed.", error);
        fail(res, 500, "Unable to verify demo payment right now.");
    }
}

export async function simulatePayment(
    req: AuthRequest,
    res: Response,
): Promise<void> {
    try {
        if (!req.userId) {
            fail(res, 401, "Please sign in to continue.");
            return;
        }
        if (!requireEnabledPayment(res)) return;

        const transactionId = req.params.transactionId;
        if (!isValidObjectId(transactionId)) {
            fail(res, 404, "We could not find that payment.");
            return;
        }
        const body = asRecord(req.body);
        const outcome = body?.outcome;
        if (outcome !== "success" && outcome !== "failed" && outcome !== "cancelled") {
            fail(res, 400, "Choose a valid simulated outcome.");
            return;
        }

        const existing = (await Transaction.findById(transactionId).lean()) as
            | TransactionLean
            | null;
        if (!existing || String(existing.customer) !== req.userId) {
            fail(res, 404, "We could not find that payment.");
            return;
        }

        if (
            outcome === "success" &&
            existing.paymentStatus === "succeeded" &&
            existing.settlementState === "committed"
        ) {
            const appointment = (await Appointment.findById(existing.appointment).lean()) as
                | AppointmentLean
                | null;
            res.status(200).json({
                success: true,
                idempotentReplay: true,
                data: {
                    transaction: formatTransaction(existing),
                    ...(appointment ? { appointment: formatAppointment(appointment) } : {}),
                },
            });
            return;
        }

        if (!canSimulateTransaction(existing)) {
            fail(res, 409, "This payment cannot be simulated.");
            return;
        }

        if (outcome === "success") {
            const submittedCode = body?.verificationCode ?? body?.code;
            if (!verifyDemoVerificationCode(submittedCode)) {
                await Transaction.updateOne(
                    { _id: existing._id },
                    {
                        $inc: { verificationAttempts: 1 },
                        $set: { failureReason: "invalid_demo_verification_code" },
                    },
                );
                res.status(422).json({
                    success: false,
                    code: "verification_failed",
                    message:
                        "Invalid demo verification code. Please enter the authorized sandbox code and try again.",
                });
                return;
            }
            await Transaction.updateOne(
                { _id: existing._id },
                { $set: { verifiedAt: new Date() }, $unset: { failureReason: 1 } },
            );
        }

        const result =
            outcome === "success"
                ? await settleTransactionSuccess({
                      transactionId,
                      finalStatus: "succeeded",
                      requireMethod: existing.paymentMethod as PaymentMethodId,
                      allowedActiveStatuses: ["pending", "processing"],
                  })
                : await settleTransactionFailure({
                      transactionId,
                      outcome,
                      failureReason:
                          outcome === "failed"
                              ? "simulated_failure"
                              : "simulated_cancelled",
                  });

        res.status(200).json({
            success: true,
            idempotentReplay: result.idempotentReplay,
            data: {
                transaction: formatTransaction(result.transaction),
                appointment: formatAppointment(result.appointment),
            },
        });
    } catch (error) {
        if (handlePaymentError(res, error)) return;
        logFailure("Payment simulation failed.", error);
        fail(res, 500, "Unable to simulate TEST payment right now.");
    }
}
