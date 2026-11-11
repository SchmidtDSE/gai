# Contributing
Thank you for your time! This guide will help you get started contributing to the Gai project. Looking for a place to start? See the [issues tracker](https://github.com/SchmidtDSE/gai/issues) to report an issue, ask a question, or look for something that needs help. Issues tagged with "good first issue" are great places to get started.

<br>
<br>

## Welcome
Thank you for your contribution! We appreciate the community's help in any capacity from filing an issue to opening a pull request. No matter how your contribution shows up, we are happy you are here.

<br>
<br>

## Coding Guidelines
To ensure the conceptual integrity and readability of our code, we have a few guidelines for **ECMAScript**:

 - Please follow the [Google JavaScript Style Guide](https://google.github.io/styleguide/jsguide.html).
 - Tests are encouraged using QUnit.
 - Use JSDoc comments for documentation. We will generate JSDoc for the project.
 - Use 2-space indentation.
 - Use double quotes for strings.
 - Maximum line length: 100 characters.
 - Include trailing commas in multi-line structures.

**Do not worry if you aren't sure that you met all of the guidelines!** We encourage pull requests and are happy to work through any necessary outstanding tasks with you. We're here to help if you get stuck or are unsure about anything.

<br>
<br>

## Automated Tests and Checks
When you submit a pull request, several automated tests and checks will run. Don't worry if some fail at first - we're happy to help you get them passing! We encourage you to try to get these to pass prior to opening a pull request:

```bash
# Run QUnit tests
bash ./support/install_deps.sh  # first time only
pnpm exec grunt

# Lint production code (the flag avoids an error while js/ has no .js files yet)
pnpm exec eslint --no-error-on-unmatched-pattern ./js/*.js

# Lint test code
pnpm exec eslint ./test/*.js

# Auto-fix linting issues where possible
pnpm exec eslint --no-error-on-unmatched-pattern --fix ./js/*.js ./test/*.js
```

All of these checks are described in detail in [DEVELOPING.md](DEVELOPING.md). If you run into issues, please don't hesitate to ask for help in your pull request.

<br>
<br>

## Design Choices
There are reasonable differences of opinion in the community about ideal implementations. That in mind, there are a few opinionated choices we've made in the design of this project that we will maintain moving forward. We encourage folks in our community to open issues if they wish to discuss these design choices further but, at this time, we may not merge pull requests that do not conform to these choices.

 1. We use vanilla ECMAScript with no required npm, transpilation, or bundler for consumers. The library must be importable as plain ES modules.
 2. We do not use CDNs at runtime for privacy reasons. Third party code is downloaded at build time by `support/install_deps.sh` (hash-checked, not committed) and runtime CDN PRs are discouraged.
 3. Everything runs in the browser. There is no DSE-hosted server, users choose their own endpoint, and privacy comes first.
 4. Due to recurring security issues, we ask that you please use pnpm and not npm.
 5. Immutability is preferred where possible. Builder patterns are considered compliant.

Please reach out if you have further questions about these guidelines or want to discuss alternative approaches.

<br>
<br>

## Scope
There are some limitations of scope for this project:

 - Vanilla ES modules with no build step required for consumers.
 - OpenAI compatible endpoints are the target.
 - Tools and MCP support are opt-in add-ons.

<br>
<br>

## Development Environment
See [DEVELOPING.md](https://github.com/SchmidtDSE/gai/blob/main/DEVELOPING.md) for setup instructions.

<br>
<br>

## Procedure
If you would like to contribute code but don't have a specific issue to address, thank you! Please look for issues tagged "good first issue" on the issue tracker. To make a contribution, please:

 - If one is not already open, [open an issue](https://github.com/SchmidtDSE/gai/issues).
 - [Open a pull request](https://github.com/SchmidtDSE/gai/pulls).
 - Mark the pull request as draft until you pass checks and are ready for review.
 - Indicate that your pull request closes your issue by saying "closes #" followed by your issue number in the PR description.
 - Request a review when ready.

We apologize for the formality but there's just a few logistical pieces to keep in mind: by contributing, you attest that you are legally permitted to provide code to the project and that you are both able and agree to release that code under the [project's BSD-3-Clause license](https://github.com/SchmidtDSE/gai/blob/main/LICENSE.md).

<br>
<br>

## Use of Generative AI
We welcome use of AI coding assistants. Indeed, the maintainers of this package are using them but ask them to follow the pattern of existing code within the repository. However, we have some guidelines:

 - Unless edits are trivial, please disclose use of AI assistants by mentioning the model you used as a co-author in your commit (for example, `Co-Authored-By: Claude <noreply@anthropic.com>`). If uncertain, please add as a co-author.
 - Prompts should be narrow and all generated work should be manually evaluated before submitting to the repository either in a main / deploy branch or in a PR branch.
 - All structural choices must be made manually. AI assistants are only expected to be used for "mechanical" edits.
 - We view these resources as tools but you remain responsible for all actions taken. Any code you contribute with assistance of an AI is held to the same standard as code contributed without an AI assistant.

As with any contribution, the maintainers reserve the right to politely decline contributions and, in particular, be sure that any AI-assisted edits follow the norms, conventions, and architecture of the existing code. We make an exception for the co-author disclosure only for mechanical edits strictly replicating existing patterns in the codebase closely similar to classic refactoring tools in IDEs.

<br>
<br>

## Documentation
When adding new features or changing existing functionality:

 - Add JSDoc comments for JavaScript functions.
 - Update [DEVELOPING.md](https://github.com/SchmidtDSE/gai/blob/main/DEVELOPING.md) if you change development workflows.

<br>
<br>

## Accessibility
Please ensure contributions meet WCAG 2.0 AA guidelines or better.

<br>
<br>

## Parting Thoughts
Open source is an act of love. Please be kind and respectful of all contributors. Thank you for being part of this community.
