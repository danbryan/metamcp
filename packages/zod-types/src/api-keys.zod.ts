import { z } from "zod";

// Endpoint names this key may call; same character rule as endpoint names.
// NULL (or omitted on create) leaves the key valid on every endpoint.
const AllowedEndpointsSchema = z
  .array(
    z
      .string()
      .min(1)
      .regex(
        /^[a-zA-Z0-9_-]+$/,
        "Endpoint names can only contain letters, numbers, underscores, and hyphens",
      ),
  )
  .min(1, "List at least one endpoint, or send null to lift the restriction")
  .nullable();

// Agent role for the audit line and tool middleware. NULL uses the key name.
const ApiKeyRoleSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9_-]+$/,
    "Role can only contain letters, numbers, underscores, and hyphens",
  )
  .nullable();

// Base API Key schemas
export const ApiKeySchema = z.object({
  uuid: z.string().uuid(),
  name: z.string(),
  key: z.string(),
  user_id: z.string().nullable(),
  created_at: z.date(),
  is_active: z.boolean(),
  allowed_endpoints: z.array(z.string()).nullable().optional(),
  role: z.string().nullable().optional(),
});

export const CreateApiKeyFormSchema = z.object({
  name: z
    .string()
    .min(1, "validation:apiKeyName.required")
    .max(100, "Name must be less than 100 characters")
    .regex(
      /^[a-zA-Z0-9_\s-]+$/,
      "Name can only contain letters, numbers, spaces, underscores, and hyphens",
    ),
  user_id: z.string().nullable().optional(),
});

export const CreateApiKeyRequestSchema = z.object({
  name: z
    .string()
    .min(1, "validation:apiKeyName.required")
    .max(100, "Name must be less than 100 characters")
    .regex(
      /^[a-zA-Z0-9_\s-]+$/,
      "Name can only contain letters, numbers, spaces, underscores, and hyphens",
    ),
  user_id: z.string().nullable().optional(),
  allowed_endpoints: AllowedEndpointsSchema.optional(),
  role: ApiKeyRoleSchema.optional(),
});

export const CreateApiKeyResponseSchema = z.object({
  uuid: z.string().uuid(),
  name: z.string(),
  key: z.string(),
  created_at: z.date(),
});

export const UpdateApiKeyRequestSchema = z.object({
  uuid: z.string().uuid(),
  name: z
    .string()
    .min(1, "validation:apiKeyName.required")
    .max(100, "Name must be less than 100 characters")
    .regex(
      /^[a-zA-Z0-9_\s-]+$/,
      "Name can only contain letters, numbers, spaces, underscores, and hyphens",
    )
    .optional(),
  is_active: z.boolean().optional(),
  allowed_endpoints: AllowedEndpointsSchema.optional(),
  role: ApiKeyRoleSchema.optional(),
});

export const UpdateApiKeyResponseSchema = z.object({
  uuid: z.string().uuid(),
  name: z.string(),
  key: z.string(),
  created_at: z.date(),
  is_active: z.boolean(),
  allowed_endpoints: z.array(z.string()).nullable().optional(),
  role: z.string().nullable().optional(),
});

export const DeleteApiKeyRequestSchema = z.object({
  uuid: z.string().uuid(),
});

export const DeleteApiKeyResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
});

export const ListApiKeysResponseSchema = z.object({
  apiKeys: z.array(
    z.object({
      uuid: z.string().uuid(),
      name: z.string(),
      key: z.string(),
      created_at: z.date(),
      is_active: z.boolean(),
      user_id: z.string().nullable(),
      allowed_endpoints: z.array(z.string()).nullable().optional(),
      role: z.string().nullable().optional(),
    }),
  ),
});

export const ValidateApiKeyRequestSchema = z.object({
  key: z.string(),
});

export const ValidateApiKeyResponseSchema = z.object({
  valid: z.boolean(),
  user_id: z.string().optional(),
  key_uuid: z.string().uuid().optional(),
});

// Repository schemas
export const ApiKeyCreateInputSchema = z.object({
  name: z.string(),
  user_id: z.string().nullable().optional(),
  is_active: z.boolean().optional().default(true),
  allowed_endpoints: z.array(z.string()).nullable().optional(),
  role: z.string().nullable().optional(),
});

export const ApiKeyUpdateInputSchema = z.object({
  name: z.string().optional(),
  is_active: z.boolean().optional(),
  allowed_endpoints: z.array(z.string()).nullable().optional(),
  role: z.string().nullable().optional(),
});

// Type exports
export type ApiKey = z.infer<typeof ApiKeySchema>;
export type CreateApiKeyForm = z.infer<typeof CreateApiKeyFormSchema>;
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponseSchema>;
export type UpdateApiKeyRequest = z.infer<typeof UpdateApiKeyRequestSchema>;
export type UpdateApiKeyResponse = z.infer<typeof UpdateApiKeyResponseSchema>;
export type DeleteApiKeyRequest = z.infer<typeof DeleteApiKeyRequestSchema>;
export type DeleteApiKeyResponse = z.infer<typeof DeleteApiKeyResponseSchema>;
export type ListApiKeysResponse = z.infer<typeof ListApiKeysResponseSchema>;
export type ValidateApiKeyRequest = z.infer<typeof ValidateApiKeyRequestSchema>;
export type ValidateApiKeyResponse = z.infer<
  typeof ValidateApiKeyResponseSchema
>;
export type ApiKeyCreateInput = z.infer<typeof ApiKeyCreateInputSchema>;
export type ApiKeyUpdateInput = z.infer<typeof ApiKeyUpdateInputSchema>;
