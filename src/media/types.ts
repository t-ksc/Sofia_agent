import type { ChatImage } from "../models/types.js";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_CHAT_IMAGES = 4;
export const MAX_EXTRACTED_TEXT_CHARS = 20_000;
export const MAX_IMAGE_EDGE = 1_568;
export const VISION_UNAVAILABLE_MESSAGE =
  "อ่านภาพไม่ได้ เพราะโมเดลปัจจุบันไม่รองรับการมองภาพ / Image reading needs a vision-capable SOFIA_VISION_MODEL. I cannot see the attached image with the current model.";

export interface IngestedChatMedia {
  images: ChatImage[];
  extractedText: string;
  notes: string[];
}

export interface ChatImageInput {
  url?: string;
  base64?: string;
  mediaType?: string;
  filename?: string;
}
