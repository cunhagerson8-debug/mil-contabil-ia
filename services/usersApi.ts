import { apiRequest } from "./apiClient.js";
import type { HrCompanyPermissionGrant, HrPermission } from "../modules/auth/types";

export interface ManagedUserDto {
  id: string;
  firmId: string | null;
  firmName?: string;
  role: string;
  status: string;
  fullName: string;
  email: string;
  phone?: string;
  avatarUrl?: string;
  mfaEnabled: boolean;
  lastLoginAt?: string;
  companyAccess?: string[];
  canManageCompanies?: boolean;
  hrPermissions?: HrCompanyPermissionGrant[];
  createdAt?: string;
  invitedAt?: string;
  invitedBy?: string;
}

export type PendingInvitation = Pick<ManagedUserDto, "id" | "email" | "fullName" | "role" | "firmId" | "firmName" | "invitedAt"> & {
  invitationId: string;
  status: "invited";
};

export const usersApi = {
  async pendingInvitations() {
    const { users } = await apiRequest<{ users: PendingInvitation[] }>("/api/users/invitations/pending");
    return users;
  },

  async resendInvitation(invitationId: string) {
    return apiRequest<{ emailSent: boolean }>(`/api/users/invitations/${encodeURIComponent(invitationId)}/resend`, {
      method: "POST",
    });
  },

  async list(filters?: { role?: string; status?: string; search?: string }) {
    const query: Record<string, string | undefined> = {};
    if (filters?.role) query.role = filters.role;
    if (filters?.status) query.status = filters.status;
    if (filters?.search) query.search = filters.search;
    const res = await apiRequest<{ users: ManagedUserDto[] }>("/api/users", { query });
    return res.users;
  },

  async getById(id: string) {
    const res = await apiRequest<{ user: ManagedUserDto }>(`/api/users/${id}`);
    return res.user;
  },

  async invite(data: { email: string; fullName: string; role: string; firmId?: string }) {
    return apiRequest<{ user: ManagedUserDto; emailSent: boolean }>("/api/users/invite", { method: "POST", body: data });
  },

  async updateStatus(id: string, status: string) {
    const res = await apiRequest<{ user: ManagedUserDto }>(`/api/users/${id}/status`, { method: "PATCH", body: { status } });
    return res.user;
  },

  async updateRole(id: string, role: string) {
    const res = await apiRequest<{ user: ManagedUserDto }>(`/api/users/${id}/role`, { method: "PATCH", body: { role } });
    return res.user;
  },

  async replaceHrPermissions(userId: string, companyId: string, permissions: HrPermission[]) {
    const res = await apiRequest<{ hrPermission: { userId: string; companyId: string; permissions: HrPermission[] } }>(
      `/api/users/${userId}/companies/${companyId}/hr-permissions`,
      { method: "PUT", body: { permissions } },
    );
    return res.hrPermission;
  },
};
