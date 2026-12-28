export type Status = 'active' | 'inactive';

/** A login account — the person who owns the household / marks attendance. */
export interface User {
  /** Supabase auth.uid() once signed in; a locally-minted UUID before that. */
  id: string;
  name: string;
  email_id: string | null;
  /**
   * 10 digits, no +91 prefix stored. Nullable since Phase 7: email is the
   * credential and the number is ordinary information an account may never
   * have supplied. See version_nov26.md.
   */
  phone: string | null;
  resi_address: string | null;
  status: Status;
  /**
   * When this account first ever signed up - write-once, never shown.
   * Sourced from Supabase auth.users.created_at so it survives a reinstall or
   * a new phone. Null only on a row that predates v4 and has never synced.
   */
  join_date: string | null;
  created_at: string; // ISO string
  updated_at: string;
}

export type NewUser = Pick<User, 'name'> &
  Partial<Pick<User, 'phone' | 'email_id' | 'resi_address' | 'status'>>;

export interface Session {
  userId: string;
  name: string;
  phone: string | null;
  issuedAt: string;
}
