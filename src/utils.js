import Module from "node:module";
import path from "node:path";
import url from "node:url";

import { cosmiconfig, defaultLoadersSync } from "cosmiconfig";

import { createCompilationCache } from "./compilation-cache";

const parentModule = module;

const stat = (inputFileSystem, filePath) =>
  new Promise((resolve, reject) => {
    inputFileSystem.stat(filePath, (err, stats) => {
      if (err) {
        reject(err);
      }
      resolve(stats);
    });
  });

function exec(code, loaderContext) {
  const { resource, context } = loaderContext;

  const module = new Module(resource, parentModule);

  module.paths = Module._nodeModulePaths(context);
  module.filename = resource;

  module._compile(code, resource);

  return module.exports;
}

let tsLoader;

const MODULE_NAME = "postcss";

const createSearchPlaces = (moduleName) => [
  // Prefer popular format
  "package.json",
  `${moduleName}.config.js`,
  `${moduleName}.config.mjs`,
  `${moduleName}.config.cjs`,
  `${moduleName}.config.ts`,
  `${moduleName}.config.mts`,
  `${moduleName}.config.cts`,
  `.${moduleName}rc`,
  `.${moduleName}rc.json`,
  `.${moduleName}rc.js`,
  `.${moduleName}rc.mjs`,
  `.${moduleName}rc.cjs`,
  `.${moduleName}rc.ts`,
  `.${moduleName}rc.mts`,
  `.${moduleName}rc.cts`,
  `.${moduleName}rc.yaml`,
  `.${moduleName}rc.yml`,
  `.config/${moduleName}rc`,
  `.config/${moduleName}rc.json`,
  `.config/${moduleName}rc.yaml`,
  `.config/${moduleName}rc.yml`,
  `.config/${moduleName}rc.js`,
  `.config/${moduleName}rc.mjs`,
  `.config/${moduleName}rc.cjs`,
  `.config/${moduleName}rc.ts`,
  `.config/${moduleName}rc.mts`,
  `.config/${moduleName}rc.cts`,
];

const SEARCH_PLACES = createSearchPlaces(MODULE_NAME);

function createExplorer() {
  const moduleName = MODULE_NAME;
  const searchPlaces = createSearchPlaces(moduleName);

  const loaders = {
    ".js": async (...args) => {
      let result;

      try {
        result = defaultLoadersSync[".js"](...args);
      } catch (error) {
        let importESM;

        try {
          // eslint-disable-next-line no-new-func
          importESM = new Function("id", "return import(id);");
        } catch {
          importESM = null;
        }

        if (
          error.code === "ERR_REQUIRE_ESM" &&
          url.pathToFileURL &&
          importESM
        ) {
          const urlForConfig = url.pathToFileURL(args[0]);

          result = await importESM(urlForConfig);
        } else {
          throw error;
        }
      }

      if (result.default) {
        return result.default;
      }

      return result;
    },
    ".cjs": defaultLoadersSync[".cjs"],
    ".mjs": async (...args) => {
      let result;
      let importESM;

      try {
        // eslint-disable-next-line no-new-func
        importESM = new Function("id", "return import(id);");
      } catch {
        importESM = null;
      }

      if (url.pathToFileURL && importESM) {
        const urlForConfig = url.pathToFileURL(args[0]);

        result = await importESM(urlForConfig);
      } else {
        throw new Error("ESM is not supported");
      }

      if (result.default) {
        return result.default;
      }

      return result;
    },
  };

  if (!tsLoader) {
    const opts = { interopDefault: true };

    const { createJiti } = require("jiti");

    const jiti = createJiti(__filename, opts);

    tsLoader = (filepath) => jiti.import(filepath, { default: true });
  }

  loaders[".cts"] = tsLoader;
  loaders[".mts"] = tsLoader;
  loaders[".ts"] = tsLoader;

  return cosmiconfig(moduleName, {
    searchStrategy: "global",
    searchPlaces,
    loaders,
  });
}

// One explorer per compilation, so all files share its search and load caches.
// A new compilation (e.g. a watch rebuild) gets a new explorer.
const explorerCache = createCompilationCache();

// Register the config files cosmiconfig checked, but did not find, as missing
// dependencies. Without this a new config closer to the resource does not
// invalidate persistent caches such as webpack's filesystem cache.
function addMissingConfigDependencies(loaderContext, searchPath, result) {
  if (typeof loaderContext.addMissingDependency !== "function") {
    return;
  }

  const stopDirectory = path.resolve(
    result
      ? path.dirname(result.filepath)
      : loaderContext.rootContext || path.parse(searchPath).root,
  );
  const foundFile = result ? path.resolve(result.filepath) : null;
  let directory = path.resolve(searchPath);

  while (true) {
    for (const searchPlace of SEARCH_PLACES) {
      const candidate = path.join(directory, searchPlace);

      if (candidate !== foundFile) {
        loaderContext.addMissingDependency(candidate);
      }
    }

    if (directory === stopDirectory) {
      break;
    }

    const parent = path.dirname(directory);

    if (parent === directory) {
      break;
    }

    directory = parent;
  }
}

async function loadConfig(loaderContext, config, postcssOptions) {
  const explicitConfig = typeof config === "string";
  const searchPath =
    typeof config === "string"
      ? path.resolve(config)
      : path.dirname(loaderContext.resourcePath);

  let stats;

  try {
    stats = await stat(loaderContext.fs, searchPath);
  } catch {
    throw new Error(`No PostCSS config found in: ${searchPath}`);
  }

  const explorer = explorerCache.get(
    loaderContext,
    [MODULE_NAME],
    createExplorer,
  );

  const result = await (stats.isFile()
    ? explorer.load(searchPath)
    : explorer.search(searchPath));

  if (!explicitConfig) {
    addMissingConfigDependencies(
      loaderContext,
      path.dirname(loaderContext.resourcePath),
      result,
    );
  }

  if (!result) {
    return {};
  }

  loaderContext.addBuildDependency(result.filepath);
  loaderContext.addDependency(result.filepath);

  if (result.isEmpty) {
    return result;
  }

  if (typeof result.config === "function") {
    const api = {
      mode: loaderContext.mode,
      file: loaderContext.resourcePath,
      // For complex use
      webpackLoaderContext: loaderContext,
      // Partial compatibility with `postcss-cli`
      env: loaderContext.mode,
      options: postcssOptions || {},
    };

    const config = result.config(api);

    return {
      ...result,
      // Copy, as the loader reads the config after async work, and in the
      // meantime the function can be called for other files of the
      // compilation, which can change and return the same object
      config:
        config && typeof config === "object" && !Array.isArray(config)
          ? { ...config }
          : config,
      isFunction: true,
    };
  }

  return result;
}

function loadPlugin(plugin, options, file) {
  try {
    let loadedPlugin = require(plugin);

    if (loadedPlugin.default) {
      loadedPlugin = loadedPlugin.default;
    }

    if (!options || Object.keys(options).length === 0) {
      return loadedPlugin;
    }

    return loadedPlugin(options);
  } catch (error) {
    throw new Error(
      `Loading PostCSS "${plugin}" plugin failed: ${error.message}\n\n(@${file})`,
      { cause: error },
    );
  }
}

function pluginFactory() {
  const listOfPlugins = new Map();

  return (plugins) => {
    if (typeof plugins === "undefined") {
      return listOfPlugins;
    }

    if (Array.isArray(plugins)) {
      for (const plugin of plugins) {
        if (Array.isArray(plugin)) {
          const [name, options] = plugin;

          listOfPlugins.set(name, options);
        } else if (plugin && typeof plugin === "function") {
          listOfPlugins.set(plugin);
        } else if (
          plugin &&
          Object.keys(plugin).length === 1 &&
          (typeof plugin[Object.keys(plugin)[0]] === "object" ||
            typeof plugin[Object.keys(plugin)[0]] === "boolean") &&
          plugin[Object.keys(plugin)[0]] !== null
        ) {
          const [name] = Object.keys(plugin);
          const options = plugin[name];

          if (options === false) {
            listOfPlugins.delete(name);
          } else {
            listOfPlugins.set(name, options);
          }
        } else if (plugin) {
          listOfPlugins.set(plugin);
        }
      }
    } else {
      const objectPlugins = Object.entries(plugins);

      for (const [name, options] of objectPlugins) {
        if (options === false) {
          listOfPlugins.delete(name);
        } else {
          listOfPlugins.set(name, options);
        }
      }
    }

    return listOfPlugins;
  };
}

async function tryRequireThenImport(module) {
  let exports;

  try {
    exports = require(module);

    return exports;
  } catch (err) {
    let importESM;

    try {
      // eslint-disable-next-line no-new-func
      importESM = new Function("id", "return import(id);");
    } catch {
      importESM = null;
    }

    if (err.code === "ERR_REQUIRE_ESM" && importESM) {
      exports = await importESM(module);

      return exports.default;
    }

    throw err;
  }
}

function resolvePlugins(config, postcssOptions, file) {
  const factory = pluginFactory();

  if (config && config.plugins) {
    factory(config.plugins);
  }

  factory(postcssOptions.plugins);

  return [...factory()].map((item) => {
    const [plugin, options] = item;

    if (typeof plugin === "string") {
      return loadPlugin(plugin, options, file);
    }

    return plugin;
  });
}

// Keys for a missing config or missing loader options
const NO_CONFIG = {};
const NO_OPTIONS = {};

// The plugins depend only on the config object and the loader options, so
// files with the same config and options share them within a compilation.
// A function config or function `postcssOptions` is called for every file and
// can return the same object with other plugins, so their plugins are not
// cached and are still created for every file.
const pluginsCache = createCompilationCache();

async function getPostcssOptions(
  loaderContext,
  loadedConfig = {},
  postcssOptions = NO_OPTIONS,
) {
  const file = loaderContext.resourcePath;

  let normalizedPostcssOptions = postcssOptions;

  if (typeof normalizedPostcssOptions === "function") {
    normalizedPostcssOptions = normalizedPostcssOptions(loaderContext);
  }

  const createPlugins = () =>
    resolvePlugins(loadedConfig.config, normalizedPostcssOptions, file);

  let plugins = [];

  try {
    plugins =
      loadedConfig.isFunction || typeof postcssOptions === "function"
        ? createPlugins()
        : pluginsCache.get(
            loaderContext,
            [loadedConfig.config || NO_CONFIG, normalizedPostcssOptions],
            createPlugins,
          );
  } catch (error) {
    loaderContext.emitError(error);
  }

  const processOptionsFromConfig = { ...loadedConfig.config };

  if (processOptionsFromConfig.from) {
    processOptionsFromConfig.from = path.resolve(
      path.dirname(loadedConfig.filepath),
      processOptionsFromConfig.from,
    );
  }

  if (processOptionsFromConfig.to) {
    processOptionsFromConfig.to = path.resolve(
      path.dirname(loadedConfig.filepath),
      processOptionsFromConfig.to,
    );
  }

  const processOptionsFromOptions = { ...normalizedPostcssOptions };

  if (processOptionsFromOptions.from) {
    processOptionsFromOptions.from = path.resolve(
      loaderContext.rootContext,
      processOptionsFromOptions.from,
    );
  }

  if (processOptionsFromOptions.to) {
    processOptionsFromOptions.to = path.resolve(
      loaderContext.rootContext,
      processOptionsFromOptions.to,
    );
  }

  // No need `plugins` and `config` for processOptions
  const { plugins: __plugins, ...optionsFromConfig } = processOptionsFromConfig;
  const {
    config: _config,
    plugins: _plugins,
    ...optionsFromOptions
  } = processOptionsFromOptions;

  const processOptions = {
    from: file,
    to: file,
    map: false,
    ...optionsFromConfig,
    ...optionsFromOptions,
  };

  if (typeof processOptions.parser === "string") {
    try {
      processOptions.parser = await tryRequireThenImport(processOptions.parser);
    } catch (error) {
      loaderContext.emitError(
        new Error(
          `Loading PostCSS "${processOptions.parser}" parser failed: ${error.message}\n\n(@${file})`,
        ),
      );
    }
  }

  if (typeof processOptions.stringifier === "string") {
    try {
      processOptions.stringifier = await tryRequireThenImport(
        processOptions.stringifier,
      );
    } catch (error) {
      loaderContext.emitError(
        new Error(
          `Loading PostCSS "${processOptions.stringifier}" stringifier failed: ${error.message}\n\n(@${file})`,
        ),
      );
    }
  }

  if (typeof processOptions.syntax === "string") {
    try {
      processOptions.syntax = await tryRequireThenImport(processOptions.syntax);
    } catch (error) {
      loaderContext.emitError(
        new Error(
          `Loading PostCSS "${processOptions.syntax}" syntax failed: ${error.message}\n\n(@${file})`,
        ),
      );
    }
  }

  if (processOptions.map === true) {
    // https://github.com/postcss/postcss/blob/main/docs/source-maps.md
    processOptions.map = { inline: true };
  }

  return { plugins, processOptions };
}

const IS_NATIVE_WIN32_PATH = /^[a-z]:[/\\]|^\\\\/i;
const ABSOLUTE_SCHEME = /^[a-z0-9+\-.]+:/i;

function getURLType(source) {
  if (source[0] === "/") {
    if (source[1] === "/") {
      return "scheme-relative";
    }

    return "path-absolute";
  }

  if (IS_NATIVE_WIN32_PATH.test(source)) {
    return "path-absolute";
  }

  return ABSOLUTE_SCHEME.test(source) ? "absolute" : "path-relative";
}

function normalizeSourceMap(map, resourceContext) {
  let newMap = map;

  // Some loader emit source map as string
  // Strip any JSON XSSI avoidance prefix from the string (as documented in the source maps specification), and then parse the string as JSON.
  if (typeof newMap === "string") {
    newMap = JSON.parse(newMap);
  }

  delete newMap.file;

  const { sourceRoot } = newMap;

  delete newMap.sourceRoot;

  if (newMap.sources) {
    newMap.sources = newMap.sources.map((source) => {
      const sourceType = getURLType(source);

      // Do no touch `scheme-relative` and `absolute` URLs
      if (sourceType === "path-relative" || sourceType === "path-absolute") {
        const absoluteSource =
          sourceType === "path-relative" && sourceRoot
            ? path.resolve(sourceRoot, path.normalize(source))
            : path.normalize(source);

        return path.relative(resourceContext, absoluteSource);
      }

      return source;
    });
  }

  return newMap;
}

function normalizeSourceMapAfterPostcss(map, resourceContext) {
  const newMap = map;

  // result.map.file is an optional property that provides the output filename.
  // Since we don't know the final filename in the webpack build chain yet, it makes no sense to have it.

  delete newMap.file;

  newMap.sourceRoot = "";

  newMap.sources = newMap.sources.map((source) => {
    if (source.indexOf("<") === 0) {
      return source;
    }

    const sourceType = getURLType(source);

    // Do no touch `scheme-relative`, `path-absolute` and `absolute` types
    if (sourceType === "path-relative") {
      return path.resolve(resourceContext, source);
    }

    return source;
  });

  return newMap;
}

function findPackageJSONDir(cwd, statSync) {
  let dir = cwd;

  for (;;) {
    try {
      if (statSync(path.join(dir, "package.json")).isFile()) {
        break;
      }
    } catch {
      // Nothing
    }

    const parent = path.dirname(dir);

    if (dir === parent) {
      dir = null;
      break;
    }

    dir = parent;
  }

  return dir;
}

function getPostcssImplementation(loaderContext, implementation) {
  let resolvedImplementation = implementation;

  if (!implementation || typeof implementation === "string") {
    const postcssImplPkg = implementation || "postcss";

    resolvedImplementation = require(postcssImplPkg);
  }

  return resolvedImplementation;
}

function syntaxErrorFactory(error) {
  let message = "\nSyntaxError\n\n";

  if (typeof error.line !== "undefined") {
    message += `(${error.line}:${error.column}) `;
  }

  if (typeof error.plugin !== "undefined") {
    message += `from "${error.plugin}" plugin: `;
  }

  message += error.file ? `${error.file} ` : "<css input> ";
  message += `${error.reason}`;

  const code = error.showSourceCode();

  if (code) {
    message += `\n\n${code}\n`;
  }

  const obj = new Error(message, { cause: error });

  obj.stack = null;

  return obj;
}

function reportError(loaderContext, callback, error) {
  if (error.file) {
    loaderContext.addDependency(error.file);
  }

  if (error.name === "CssSyntaxError") {
    callback(syntaxErrorFactory(error));
  } else {
    callback(error);
  }
}

function warningFactory(warning) {
  let message = "";

  if (typeof warning.line !== "undefined") {
    message += `(${warning.line}:${warning.column}) `;
  }

  if (typeof warning.plugin !== "undefined") {
    message += `from "${warning.plugin}" plugin: `;
  }

  message += warning.text;

  if (warning.node) {
    message += `\n\nCode:\n  ${warning.node.toString()}\n`;
  }

  const obj = new Error(message, { cause: warning });

  obj.stack = null;

  return obj;
}

export {
  exec,
  findPackageJSONDir,
  getPostcssImplementation,
  getPostcssOptions,
  loadConfig,
  normalizeSourceMap,
  normalizeSourceMapAfterPostcss,
  reportError,
  warningFactory,
};
