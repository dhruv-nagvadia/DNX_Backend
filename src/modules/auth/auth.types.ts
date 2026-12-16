import { Role } from '@prisma/client';

export interface RegisterInput {
  email: string;
  password: string;
  fullName: string;
  phone?: string;
  postalCode?: string;
  city?: string;
  state?: string;
  /** Proof the email address was verified (from verify-code); required at sign-up unless verification is off. */
  emailToken?: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

// Flat auth payload so clients get id/email/fullName/role alongside the tokens.
export interface AuthResult extends AuthTokens {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  phone: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  postalCode: string | null;
  city: string | null;
  state: string | null;
}
