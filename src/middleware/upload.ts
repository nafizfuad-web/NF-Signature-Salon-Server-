// Local uploads use disk storage; Vercel uploads use persistent Blob storage.
// Only small, image-only uploads are accepted.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { del, put } from "@vercel/blob";

export const UPLOAD_ROOT = path.resolve(process.cwd(), "uploads");
export const AVATAR_DIR = path.join(UPLOAD_ROOT, "avatars");
export const SERVICE_IMAGE_DIR = path.join(UPLOAD_ROOT, "services");
const useBlobStorage = process.env.VERCEL === "1";

const ALLOWED_IMAGE_TYPES: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
};

function createFilename(prefix: "avatar" | "service", mimetype: string): string {
    const extension = ALLOWED_IMAGE_TYPES[mimetype] ?? ".jpg";
    return `${prefix}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}${extension}`;
}

function createDiskStorage(directory: string, prefix: "avatar" | "service") {
    return multer.diskStorage({
        destination: (_req, _file, callback) => {
            void fs.promises
                .mkdir(directory, { recursive: true })
                .then(() => callback(null, directory))
                .catch((error: unknown) =>
                    callback(
                        error instanceof Error
                            ? error
                            : new Error("Unable to prepare upload storage."),
                        directory,
                    ),
                );
        },
        filename: (_req, file, callback) => {
            callback(null, createFilename(prefix, file.mimetype));
        },
    });
}

const avatarStorage = useBlobStorage
    ? multer.memoryStorage()
    : createDiskStorage(AVATAR_DIR, "avatar");

const avatarUpload = multer({
    storage: avatarStorage,
    limits: { fileSize: 2 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_TYPES, file.mimetype)) {
            callback(new Error("Please upload a JPG, PNG, WEBP or GIF image."));
            return;
        }
        callback(null, true);
    },
});

/** Express middleware wrapper that turns multer failures into safe 400 JSON responses. */
export function handleAvatarUpload(
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    avatarUpload.single("avatar")(req, res, (error: unknown) => {
        if (!error) {
            next();
            return;
        }

        const message =
            error instanceof multer.MulterError
                ? error.code === "LIMIT_FILE_SIZE"
                    ? "The image must be 2 MB or smaller."
                    : "The image upload could not be completed."
                : error instanceof Error
                  ? error.message
                  : "The image upload could not be completed.";

        res.status(400).json({ success: false, message });
    });
}

const serviceImageUpload = multer({
    storage: useBlobStorage
        ? multer.memoryStorage()
        : createDiskStorage(SERVICE_IMAGE_DIR, "service"),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_TYPES, file.mimetype)) {
            callback(new Error("Please upload a JPG, PNG, WEBP or GIF image."));
            return;
        }
        callback(null, true);
    },
});

export function handleServiceImageUpload(
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    serviceImageUpload.single("image")(req, res, (error: unknown) => {
        if (!error) {
            next();
            return;
        }
        const message =
            error instanceof multer.MulterError
                ? error.code === "LIMIT_FILE_SIZE"
                    ? "The image must be 5 MB or smaller."
                    : "The image upload could not be completed."
                : error instanceof Error
                  ? error.message
                  : "The image upload could not be completed.";
        res.status(400).json({ success: false, message });
    });
}

export class UploadStorageUnavailableError extends Error {
    constructor() {
        super("Persistent image storage is not configured for this deployment.");
        this.name = "UploadStorageUnavailableError";
    }
}

export async function saveUploadedImage(
    file: Express.Multer.File,
    category: "avatars" | "services",
): Promise<string> {
    if (useBlobStorage) {
        if (!process.env.BLOB_READ_WRITE_TOKEN?.trim()) {
            throw new UploadStorageUnavailableError();
        }
        const prefix = category === "avatars" ? "avatar" : "service";
        const blob = await put(
            `${category}/${createFilename(prefix, file.mimetype)}`,
            file.buffer,
            { access: "public", contentType: file.mimetype },
        );
        return blob.url;
    }

    if (!file.path) {
        throw new Error("The uploaded image was not stored on disk.");
    }
    return `/uploads/${category}/${path.basename(file.path)}`;
}

/** Only local avatar files and images in this application's Blob store are deleted. */
export function avatarPathFromUrl(url: string | undefined): string | null {
    if (!url || !url.startsWith("/uploads/avatars/")) return null;
    const relative = url.slice("/uploads/".length);
    const resolved = path.resolve(UPLOAD_ROOT, relative);
    if (!resolved.startsWith(AVATAR_DIR + path.sep)) return null;
    return resolved;
}

export async function deleteAvatarFile(url: string | undefined): Promise<void> {
    if (url && useBlobStorage) {
        let isOwnedBlob = false;
        try {
            const parsed = new URL(url);
            isOwnedBlob =
                parsed.protocol === "https:" &&
                parsed.hostname.endsWith(".public.blob.vercel-storage.com");
        } catch {
            return;
        }
        if (isOwnedBlob) {
            try {
                await del(url);
            } catch (error) {
                console.warn("Avatar file cleanup failed.", {
                    errorName: error instanceof Error ? error.name : "UnknownError",
                });
            }
            return;
        }
    }

    const filePath = avatarPathFromUrl(url);
    if (!filePath) return;
    try {
        await fs.promises.unlink(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            console.warn("Avatar file cleanup failed.", {
                errorName: error instanceof Error ? error.name : "UnknownError",
            });
        }
    }
}
