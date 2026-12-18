import { z } from "zod";

// Long enough for any real endpoint, and keeps the work done on a caller-supplied URL bounded.
export const baseUrlSchema = z.string().max(2048, "Base URL must be at most 2048 characters");
