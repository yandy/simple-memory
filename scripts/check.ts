import { checkHostDeps } from "./host-deps.ts";
import { checkLicenseSource } from "./license-source.ts";
import { checkMemoryCoreDeps } from "./memory-core-deps.ts";

checkLicenseSource();
checkHostDeps();
checkMemoryCoreDeps();
