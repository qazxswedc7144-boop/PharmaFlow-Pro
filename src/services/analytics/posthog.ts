import posthog from 'posthog-js';

const token = import.meta.env.VITE_PUBLIC_POSTHOG_PROJECT_TOKEN as string | undefined;
const host = import.meta.env.VITE_PUBLIC_POSTHOG_HOST as string | undefined;

if (typeof window !== 'undefined') {
  const missing = !token ? 'VITE_PUBLIC_POSTHOG_PROJECT_TOKEN' : !host ? 'VITE_PUBLIC_POSTHOG_HOST' : null;
  if (missing) {
    if (import.meta.env.DEV) {
      throw new Error(
        `${missing} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missing} is configured`
      );
    }
  } else {
    posthog.init(token as string, {
      api_host: host as string,
      defaults: '2026-01-30',
      capture_exceptions: true,
      debug: import.meta.env.DEV,
    });
  }
}

export default posthog;
