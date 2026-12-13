/** 密钥掩码与数值输入校验：profiles 与 runtime 共用，独立成文件以避免两者相互 import。 */

export function maskSecret(secret: string): string {
  if (!secret) return "";
  if (secret.length <= 8) return "*".repeat(secret.length);
  return `${secret.slice(0, 3)}${"*".repeat(8)}${secret.slice(-4)}`;
}

/** 非负数值的字符串形式；空串表示「显式清空」，非法值返回 `undefined`。 */
export function normalizeRate(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? String(value) : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return "";
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? trimmed : undefined;
}

/** 正整数 token 数；空串表示「未填」，非法值返回 `undefined`。 */
export function normalizeTokens(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? String(value) : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return "";
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? String(parsed) : undefined;
}
