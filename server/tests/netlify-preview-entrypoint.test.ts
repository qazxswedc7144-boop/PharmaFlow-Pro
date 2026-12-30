import { describe, expect, it } from "vitest";
import { configurePreviewRuntime } from "../../netlify/functions/api.js";

function previewEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CONTEXT: "deploy-preview",
    PREVIEW_DATABASE_URL: "postgresql://preview:secret@db.preview-project.supabase.co:5432/postgres",
    PREVIEW_DIRECT_URL: "postgresql://preview:secret@db.preview-project.supabase.co:5432/postgres",
    PREVIEW_DATABASE_HOST: "db.preview-project.supabase.co",
    PRODUCTION_DATABASE_HOST: "db.production-project.supabase.co",
    PREVIEW_JWT_SECRET: "preview-access-secret-that-is-at-least-32-bytes",
    PREVIEW_JWT_REFRESH_SECRET: "preview-refresh-secret-that-is-at-least-32-bytes",
    PREVIEW_ENCRYPTION_KEY: "preview-encryption-key-that-is-at-least-32-bytes",
    ...overrides,
  };
}

describe("Netlify preview runtime isolation", () => {
  it("maps only validated preview values to the runtime's standard variables", () => {
    const env = previewEnvironment({
      DATABASE_URL: "postgresql://wrong:wrong@db.production-project.supabase.co:5432/postgres",
      DIRECT_URL: "postgresql://wrong:wrong@db.production-project.supabase.co:5432/postgres",
    });

    configurePreviewRuntime(env);

    expect(env.DATABASE_URL).toBe(env.PREVIEW_DATABASE_URL);
    expect(env.DIRECT_URL).toBe(env.PREVIEW_DIRECT_URL);
    expect(env.JWT_SECRET).toBe(env.PREVIEW_JWT_SECRET);
    expect(env.JWT_REFRESH_SECRET).toBe(env.PREVIEW_JWT_REFRESH_SECRET);
    expect(env.ENCRYPTION_KEY).toBe(env.PREVIEW_ENCRYPTION_KEY);
    expect(env.NODE_ENV).toBe("production");
  });

  it.each(["production", "dev", ""])("rejects non-preview Netlify context %s", (context) => {
    expect(() => configurePreviewRuntime(previewEnvironment({ CONTEXT: context })))
      .toThrow(/only in deploy-preview or branch-deploy/);
  });

  it("rejects a preview URL that points at the production database host", () => {
    const env = previewEnvironment({
      PREVIEW_DATABASE_URL: "postgresql://user:secret@db.lvxjgmrustmytfhkdzvr.supabase.co:5432/postgres",
      PREVIEW_DIRECT_URL: "postgresql://user:secret@db.lvxjgmrustmytfhkdzvr.supabase.co:5432/postgres",
      PREVIEW_DATABASE_HOST: "db.lvxjgmrustmytfhkdzvr.supabase.co",
      PRODUCTION_DATABASE_HOST: "db.some-other-host.supabase.co",
    });

    expect(() => configurePreviewRuntime(env)).toThrow(/production database access is denied/);
  });

  it("rejects a direct URL whose host differs from the approved preview host", () => {
    const env = previewEnvironment({
      PREVIEW_DIRECT_URL: "postgresql://preview:secret@other-project.supabase.co:5432/postgres",
    });

    expect(() => configurePreviewRuntime(env)).toThrow(/production database access is denied/);
  });

  it("fails closed when preview-only credentials are missing", () => {
    const env = previewEnvironment({ PREVIEW_DATABASE_URL: undefined });

    expect(() => configurePreviewRuntime(env)).toThrow(/configuration is missing/);
  });
});
