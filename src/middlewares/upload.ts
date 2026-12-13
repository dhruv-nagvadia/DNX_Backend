import path from 'node:path';
import multer from 'multer';
import { env } from '@/config';
import { ApiError } from '@/utils/ApiError';

// Photos used to be written to this folder. They now go to the database (see lib/imageStore), but files
// already here keep being served so older links still load where the disk survived (e.g. local dev).
export const UPLOAD_DIR = path.resolve(process.cwd(), 'uploads', env.NODE_ENV);

// Held in memory just long enough to be saved: no disk involved.
const storage = multer.memoryStorage();

/** Multer instance for business image uploads (max 10MB each, any image type). */
export const imageUpload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    // SVG isn't renderable by React Native's <Image>, so block it (it would show
    // blank in the app). Accept every other image format (jpeg, png, webp, …).
    if (file.mimetype === 'image/svg+xml') {
      cb(ApiError.badRequest('SVG images aren’t supported — please upload a JPG, PNG or WEBP.'));
    } else if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(ApiError.badRequest('Only image files are allowed'));
    }
  },
});
