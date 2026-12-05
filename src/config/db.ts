
import mongoose from "mongoose";

let connectionPromise: Promise<void> | null = null;

const connectDB = async (mongoURI: string): Promise<void> => {
    if (connectionPromise) {
        return connectionPromise;
    }

    if (mongoose.connection.readyState === 1) {
        return;
    }

    if (mongoose.connection.readyState === 2) {
        await mongoose.connection.asPromise();
        return;
    }

    connectionPromise = mongoose.connect(mongoURI).then(() => undefined);
    try {
        await connectionPromise;
    } finally {
        connectionPromise = null;
    }
};

export default connectDB;
