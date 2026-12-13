import { Request, Response } from 'express';
import { prisma } from '@/lib/prisma';

/**
 * Where owner-uploaded photos live. They are kept in the database, not on the server's disk, because
 * hosted platforms wipe local files on every deploy and restart, which left businesses pointing at photos
 * that no longer existed. To move to object storage (S3, R2, Cloudinary) later, replace these two functions;
 * nothing else needs to change, because callers only ever see the returned URL.
 */

/** Saves one uploaded photo and returns the public URL that serves it. */
export async function saveUploadedImage(req: Request, file: Express.Multer.File): Promise<string> {
  const row = await prisma.uploadedImage.create({
    data: { mimeType: file.mimetype, sizeBytes: file.size, data: file.buffer },
    select: { id: true },
  });
  return `${req.protocol}://${req.get('host')}/uploads/${row.id}`;
}

/** GET /uploads/:id — sends a stored photo. A trailing extension ("…/abc.jpg") is ignored. */
export async function serveUploadedImage(req: Request, res: Response): Promise<void> {
  const id = req.params.id.replace(/\.[a-z0-9]{2,5}$/i, '');
  const image = await prisma.uploadedImage.findUnique({
    where: { id },
    select: { mimeType: true, sizeBytes: true, data: true },
  });
  if (!image) {
    res.status(404).end();
    return;
  }
  res.set({
    'Content-Type': image.mimeType,
    'Content-Length': String(image.sizeBytes),
    // The id never points at different bytes, so browsers and the CDN can keep it for good.
    'Cache-Control': 'public, max-age=31536000, immutable',
  });
  res.end(Buffer.from(image.data));
}
