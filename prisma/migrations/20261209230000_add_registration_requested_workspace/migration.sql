-- A self-registration may ask an administrator for a workspace that does not exist yet
ALTER TABLE "registration_requests" ADD COLUMN "requested_workspace" TEXT;
