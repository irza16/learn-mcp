import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { AUTH_BASE_PATH, AUTH_ISSUER_URL, AUTH_ORIGIN, MCP_RESOURCE_URL } from "./auth-urls";

type AuthDatabase = NonNullable<BetterAuthOptions["database"]>;
type ActiveOrganizationLookup = (sessionId: string) => Promise<string | null>;

export function createAuth(
  database: AuthDatabase,
  secret: string | undefined,
  getActiveOrganizationId?: ActiveOrganizationLookup,
) {
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be set to a random value of at least 32 characters.");
  }

  return betterAuth({
    appName: "Stockroom",
    baseURL: AUTH_ORIGIN,
    basePath: AUTH_BASE_PATH,
    secret,
    database,
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    disabledPaths: ["/token"],
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/oauth2/register": { window: 60, max: 5 },
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
      },
    },
    plugins: [
      jwt({
        issuer: AUTH_ISSUER_URL,
        disableSettingJwtHeader: true,
      }),
      organization(),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        postLogin: {
          page: "/post-login",
          shouldRedirect: ({ isContinuation }) => !isContinuation,
          consentReferenceId: ({ session }) =>
            typeof session.activeOrganizationId === "string"
              ? session.activeOrganizationId
              : undefined,
        },
        resource: MCP_RESOURCE_URL,
        scopes: ["mcp:tools"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: ["mcp:tools"],
        clientRegistrationDefaultApplicationType: "infer",
        refreshTokenReuseInterval: 0,
        extensions: getActiveOrganizationId === undefined
          ? []
          : [{
            claims: {
              accessToken: async ({ sessionId }) => {
                if (sessionId === undefined) return {};
                const orgId = await getActiveOrganizationId(sessionId);
                return orgId === null ? {} : { orgId };
              },
            },
          }],
      }),
    ],
  });
}
