import Google from "@auth/core/providers/google";
import { Password } from "@convex-dev/auth/providers/Password";
import { convexAuth } from "@convex-dev/auth/server";
import type { MutationCtx } from "./_generated/server";

function assertAllowedEmail(rawEmail: unknown): string {
  const email = String(rawEmail ?? "").trim().toLowerCase();
  const allowedEmail = process.env.ALLOWED_EMAIL?.trim().toLowerCase();
  if (allowedEmail && email !== allowedEmail) {
    throw new Error("This Reaction Vault is restricted to its owner.");
  }
  return email;
}

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    Google({
      profile(profile) {
        const email = assertAllowedEmail(profile.email);
        return {
          id: profile.sub,
          name: profile.name,
          email,
          image: profile.picture,
        };
      },
    }),
    Password({
      profile(params) {
        const email = assertAllowedEmail(params.email);
        const name = params.name ? String(params.name).trim() : "";
        const profile: Record<string, string> & { email: string } = { email };
        if (name) {
          profile.name = name;
        }
        return profile;
      },
    }),
  ],
  callbacks: {
    async createOrUpdateUser(ctx, args) {
      if (args.existingUserId) {
        return args.existingUserId;
      }

      const email = args.profile.email
        ? assertAllowedEmail(args.profile.email)
        : undefined;

      // Link Google OAuth sign-in seamlessly to an existing password account with the same email
      const db = (ctx as unknown as MutationCtx).db;
      if (email) {
        const existingUser = await db
          .query("users")
          .withIndex("email", (q) => q.eq("email", email))
          .first();

        if (existingUser) {
          const patch: Record<string, unknown> = {};
          if (args.type === "oauth" && !existingUser.emailVerificationTime) {
            patch.emailVerificationTime = Date.now();
          }
          if (typeof args.profile.name === "string" && !existingUser.name) {
            patch.name = args.profile.name;
          }
          if (typeof args.profile.image === "string" && !existingUser.image) {
            patch.image = args.profile.image;
          }
          if (Object.keys(patch).length > 0) {
            await db.patch(existingUser._id, patch);
          }
          return existingUser._id;
        }
      }

      const newUser: Record<string, unknown> = {};
      if (email) newUser.email = email;
      if (args.type === "oauth" && email) {
        newUser.emailVerificationTime = Date.now();
      }
      if (typeof args.profile.name === "string" && args.profile.name) {
        newUser.name = args.profile.name;
      }
      if (typeof args.profile.image === "string" && args.profile.image) {
        newUser.image = args.profile.image;
      }

      return await db.insert("users", newUser);
    },
  },
});
