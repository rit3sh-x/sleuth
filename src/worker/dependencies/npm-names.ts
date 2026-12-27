const PUBLIC_REGISTRIES = ["https://registry.npmjs.org/", "https://registry.yarnpkg.com/"];

const NAME = /^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

export const isPackageName = (value: unknown): value is string =>
    typeof value === "string" && value.length <= 214 && NAME.test(value);

export const isVersion = (value: unknown): value is string =>
    typeof value === "string" && value.length <= 256 && VERSION.test(value);

export const onPublicNpm = (address: unknown): boolean =>
    typeof address === "string" &&
    PUBLIC_REGISTRIES.some((registry) => address.startsWith(registry));

export const isPublicRegistry = (address: string): boolean =>
    PUBLIC_REGISTRIES.some((registry) => address === registry || `${address}/` === registry);
