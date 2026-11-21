export function areExperimentalFeaturesEnabled(): boolean {
	return process.env.DIFFRA_EXPERIMENTAL === "1";
}
