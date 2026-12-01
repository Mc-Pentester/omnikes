export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startCentralLicenseClockMonitor } = await import(
      '@omnikes/services/central-license.service'
    );
    startCentralLicenseClockMonitor();
  }
}
