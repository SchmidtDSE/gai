module.exports = function (grunt) {
  grunt.loadNpmTasks("grunt-contrib-qunit");
  grunt.loadNpmTasks("grunt-contrib-connect");

  // Detect a Chrome / Chromium executable: PUPPETEER_EXECUTABLE_PATH first, then common names.
  const {execSync} = require("child_process");
  let browserPath = null;

  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    browserPath = process.env.PUPPETEER_EXECUTABLE_PATH;
  } else {
    const candidates = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"];
    for (const candidate of candidates) {
      try {
        browserPath = execSync("which " + candidate, {encoding: "utf8"}).trim();
        if (browserPath) {
          break;
        }
      } catch (e) {
        browserPath = null;
      }
    }
  }

  if (browserPath) {
    grunt.log.writeln(`Found browser at: ${browserPath}`);
  } else {
    grunt.log.warn("Chrome / Chromium not found. Puppeteer will use its bundled Chrome.");
  }

  const puppeteerOptions = browserPath ? {executablePath: browserPath} : {};

  grunt.initConfig({
    pkg: grunt.file.readJSON("package.json"),
    connect: {
      server: {
        options: {
          port: 8000,
        },
      },
    },
    qunit: {
      withSandbox: {
        options: {
          urls: ["http://localhost:8000/test/test.html"],
          timeout: 60000,
          puppeteer: {
            ...puppeteerOptions,
            args: [],
          },
        },
      },
      withoutSandbox: {
        options: {
          urls: ["http://localhost:8000/test/test.html"],
          timeout: 60000,
          puppeteer: {
            ...puppeteerOptions,
            args: ["--no-sandbox", "--disable-setuid-sandbox"],
          },
        },
      },
    },
  });

  const bundleOptions = (args) => ({
    urls: ["http://localhost:8000/test/test_bundle.html"],
    timeout: 60000,
    puppeteer: {...puppeteerOptions, args: args},
  });

  grunt.config.set("qunit.bundleWithSandbox.options", bundleOptions([]));
  grunt.config.set(
    "qunit.bundleWithoutSandbox.options",
    bundleOptions(["--no-sandbox", "--disable-setuid-sandbox"]),
  );

  grunt.registerTask("qunit-with-fallback", function () {
    const prefix = this.args[0] || "";
    const getTarget = (name) => {
      if (prefix === "") {
        return name;
      } else {
        return prefix + name[0].toUpperCase() + name.slice(1);
      }
    };
    const done = this.async();

    grunt.log.writeln("Attempting to run Chrome with sandbox enabled...");

    grunt.util.spawn({
      grunt: true,
      args: ["qunit:" + getTarget("withSandbox")],
    }, function (error, result, code) {
      if (error || code !== 0) {
        grunt.log.warn("Chrome sandbox failed. Falling back to --no-sandbox mode.");
        grunt.log.warn(
          "This may reduce security. Consider a proper environment with sandbox support.",
        );

        grunt.task.run("qunit:" + getTarget("withoutSandbox"));
        done();
      } else {
        grunt.log.ok("Chrome ran successfully with sandbox enabled.");
        done();
      }
    });
  });

  grunt.registerTask("test", ["connect", "qunit-with-fallback"]);
  grunt.registerTask("test-bundle", ["connect", "qunit-with-fallback:bundle"]);
  grunt.registerTask("default", ["test"]);
};
