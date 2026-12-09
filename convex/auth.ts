import Google from "@auth/core/providers/google";
import { Password } from "@convex-dev/auth/providers/Password";
import { convexAuth } from "@convex-dev/auth/server";
import { z } from "zod";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";

type PasswordProfile = { email: string; name: string } | { email: string };

const OptionalNullableStringSchema = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined)
  .catch(undefined);

const ProfileFieldsSchema = z.object({
  email: OptionalNullableStringSchema,
  name: OptionalNullableStringSchema,
  image: OptionalNullableStringSchema,
});

function assertAllowedEmail(rawEmail: string | null | undefined): string {
  const email = (rawEmail ?? "").trim().toLowerCase();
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
      profile(params): PasswordProfile {
        const parsed = ProfileFieldsSchema.safeParse(params);
        const rawEmail = parsed.success ? parsed.data.email : undefined;
        const rawName = parsed.success ? parsed.data.name : undefined;
        const email = assertAllowedEmail(rawEmail);
        const name = rawName?.trim();

        if (name) {
          return { email, name };
        }

        return { email };
      },
    }),
  ],
  callbacks: {
    async createOrUpdateUser(ctx, args) {
      if (args.existingUserId) {
        return args.existingUserId;
      }

      const parsedProfile = ProfileFieldsSchema.safeParse(args.profile);
      const profileData = parsedProfile.success ? parsedProfile.data : {};

      const email = profileData.email
        ? assertAllowedEmail(profileData.email)
        : undefined;

      // SAFETY: @convex-dev/auth's generic MutationCtx wraps the project's generated Convex MutationCtx with identical runtime `db` tables.
      const db = (ctx as MutationCtx).db;

      if (email) {
        const existingUser = await db
          .query("users")
          .withIndex("email", (q) => q.eq("email", email))
          .first();

        if (existingUser) {
          const patch: Partial<Doc<"users">> = {};

          if (args.type === "oauth" && !existingUser.emailVerificationTime) {
            patch.emailVerificationTime = Date.now();
          }

          if (profileData.name && !existingUser.name) {
            patch.name = profileData.name;
          }

          if (profileData.image && !existingUser.image) {
            patch.image = profileData.image;
          }

          if (Object.keys(patch).length > 0) {
            await db.patch(existingUser._id, patch);
          }

          return existingUser._id;
        }
      }

      const newUser: Omit<Doc<"users">, "_id" | "_creationTime"> = {};

      if (email) newUser.email = email;

      if (args.type === "oauth" && email) {
        newUser.emailVerificationTime = Date.now();
      }

      if (profileData.name) newUser.name = profileData.name;

      if (profileData.image) newUser.image = profileData.image;

      return await db.insert("users", newUser);
    },
  },
});
