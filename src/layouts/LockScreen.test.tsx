import { describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const authMocks = vi.hoisted(() => ({ signOut: vi.fn() }));

vi.mock("@/features/auth/hooks/useAuth", () => ({
  useAuth: () => ({ signOut: authMocks.signOut })
}));
vi.mock("motion/react", () => ({ motion: { div: "div" } }));
vi.mock("@/components/shared/Logo", () => ({ Logo: "div", BrandName: "div" }));

import { LockScreen } from "./LockScreen";

describe("LockScreen safe exit", () => {
  it("renders an explicit sign-out and re-login escape action", () => {
    const markup = renderToStaticMarkup(
      React.createElement(LockScreen, { onUnlock: vi.fn() })
    );
    expect(markup).toContain("تسجيل الخروج / الدخول مجدداً");
  });
});
