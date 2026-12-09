import { Password } from "@convex-dev/auth/providers/Password";
import { convexAuth } from "@convex-dev/auth/server";

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    Password({
      profile(params) {
        const email = String(params.email ?? "").trim().toLowerCase();
        const allowedEmail = process.env.ALLOWED_EMAIL?.trim().toLowerCase();
        if (allowedEmail && email !== allowedEmail) {
          throw new Error("This Reaction Vault is restricted to its owner.");
        }
        const name = params.name ? String(params.name).trim() : "";
        const profile: Record<string, string> & { email: string } = { email };
        if (name) {
          profile.name = name;
        }
        return profile;
      },
    }),
  ],
});
