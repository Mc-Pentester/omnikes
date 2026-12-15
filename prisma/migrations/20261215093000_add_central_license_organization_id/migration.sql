ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS "centralLicenseOrganizationId" TEXT;
