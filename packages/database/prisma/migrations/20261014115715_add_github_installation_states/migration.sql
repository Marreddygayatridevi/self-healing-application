-- CreateTable
CREATE TABLE "GitHubInstallationState" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GitHubInstallationState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GitHubInstallationState_state_key" ON "GitHubInstallationState"("state");

-- CreateIndex
CREATE INDEX "GitHubInstallationState_userId_expiresAt_idx" ON "GitHubInstallationState"("userId", "expiresAt");

-- CreateIndex
CREATE INDEX "GitHubInstallationState_expiresAt_idx" ON "GitHubInstallationState"("expiresAt");

-- AddForeignKey
ALTER TABLE "GitHubInstallationState" ADD CONSTRAINT "GitHubInstallationState_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
