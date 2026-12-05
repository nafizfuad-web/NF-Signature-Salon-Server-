
import path from "node:path";
import dotenv from "dotenv";
import connectDB from "./config/db";
import { loadServerConfig } from "./config/env";
import createApp from "./app";
import { startPaymentReconciler } from "./lib/paymentReconciliation";

// Load .env from the server package directory.
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const config = loadServerConfig();
const app = createApp(config);

const googleOAuthDiagnostic = {
    clientId: Boolean(process.env.GOOGLE_CLIENT_ID?.trim()),
    clientSecret: Boolean(process.env.GOOGLE_CLIENT_SECRET?.trim()),
    callbackUrl: Boolean(process.env.GOOGLE_CALLBACK_URL?.trim()),
    configured: Boolean(config.googleOAuth),
};
console.log("Google OAuth diagnostic:", googleOAuthDiagnostic);

const hasAnyGoogleOAuthSetting = [
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GOOGLE_CALLBACK_URL",
].some((name) => Boolean(process.env[name]?.trim()));
if (hasAnyGoogleOAuthSetting && !config.googleOAuth) {
    console.warn(
        "Google OAuth is disabled because its required environment variables are incomplete.",
    );
}

const startServer = async (): Promise<void> => {
    try {
        await connectDB(config.mongoUri);
        startPaymentReconciler();

        app.listen(config.port, () => {
            console.log("--------------------------------");
            console.log("NF Signature Salon API Started");
            console.log(`Server listening on port ${config.port}`);
            console.log("--------------------------------");
        });
    } catch (error) {
        console.error("Server startup failed.", {
            errorName:
                error instanceof Error
                    ? error.name
                    : "UnknownError",
        });

        process.exit(1);
    }
};

startServer();
