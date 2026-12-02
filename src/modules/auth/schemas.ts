import { z } from 'zod';

const email = z.string().trim().email().max(320).transform(value => value.toLowerCase());
const normalizedPhone = z.string().trim().min(7).max(32).transform(value => value.replace(/[\s().-]/g, ''));
const phone = normalizedPhone.optional().nullable();
const password = z.string().min(8).max(72).refine(value => Buffer.byteLength(value, 'utf8') <= 72, {
  message: 'Password must be no more than 72 bytes.',
});
const sports = z.array(z.string().trim().min(1).max(60)).max(12).default([]);
// Web sign-in: "Keep me signed in" keeps the session cookie for 30 days; otherwise it ends with the browser session.
const remember = z.boolean().optional();


export const playerRegistrationSchema = z.object({
  name: z.string().trim().min(1).max(120), email, phone, password,
  confirmPassword: z.string(), preferredSports: sports, remember,
}).refine(value => value.password === value.confirmPassword, {
  path: ['confirmPassword'], message: 'Passwords do not match.',
});

export const vendorRegistrationSchema = z.object({
  name: z.string().trim().min(1).max(120), email, phone: normalizedPhone, password,
  confirmPassword: z.string(), businessName: z.string().trim().min(1).max(160),
  contactPhone: normalizedPhone.optional(), remember,
}).refine(value => value.password === value.confirmPassword, {
  path: ['confirmPassword'], message: 'Passwords do not match.',
});

export const loginSchema = z.object({
  remember,
  identifier: z.string().trim().min(1).max(320).transform(value => value.includes('@') ? value.toLowerCase() : value.replace(/[\s().-]/g, '')).optional(),
  email: email.optional(),
  password: z.string().min(1).max(72),
}).refine(value => value.identifier !== undefined || value.email !== undefined, {
  path: ['identifier'], message: 'Email or phone identifier is required.',
});
export const refreshSchema = z.object({ refreshToken: z.string().min(32).max(256) });
export const optionalRefreshSchema = z.object({ refreshToken: z.string().min(32).max(256).optional() });
export const logoutSchema = z.object({
  refreshToken: z.string().min(32).max(256).optional(),
  allDevices: z.boolean().optional(),
});
export const passwordForgotSchema = z.object({ email });
export const passwordResetSchema = z.object({
  email,
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email.'),
  password,
  confirmPassword: z.string(),
}).refine(value => value.password === value.confirmPassword, {
  path: ['confirmPassword'], message: 'Passwords do not match.',
});
const themePreference = z.preprocess(
  value => typeof value === 'string' ? value.trim().toUpperCase() : value,
  z.enum(['LIGHT', 'DARK']),
);
export const updateUserSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(), phone,
  preferredSports: sports.optional(),
  themePreference: themePreference.optional(),
}).refine(value => Object.keys(value).length > 0, 'At least one profile field is required.');
export const updateVendorSchema = z.object({
  businessName: z.string().trim().min(1).max(160).optional(),
  contactPhone: z.string().trim().min(7).max(32).optional(),
}).refine(value => Object.keys(value).length > 0, 'At least one vendor profile field is required.');

export const avatarUploadSchema = z.object({
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  // Base64 of at most 512 KB; clients resize the picked image before uploading it.
  data: z.string().trim().min(8).max(700_000).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Image data must be base64 encoded.'),
}).strict();

export type PlayerRegistration = z.infer<typeof playerRegistrationSchema>;
export type VendorRegistration = z.infer<typeof vendorRegistrationSchema>;
