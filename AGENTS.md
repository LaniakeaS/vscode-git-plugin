# Project Development Guidelines

## JetBrains Git Feature Parity

- Before adding any feature, review the relevant JetBrains IntelliJ IDEA source code. Use the original workflows, core behavior, and edge cases to guide the design and implementation.
- This extension must support every Git feature available in JetBrains IntelliJ IDEA so users can perform all the same Git operations. For each Git feature added, verify that the main workflows and important edge cases match IntelliJ IDEA. The interface may follow VS Code conventions, but the functionality and results must be equivalent.

## VSIX Packaging

- After completing and verifying any extension development work, automatically build a fresh `.vsix` using the packaging command in `README.md`. Confirm that the package was generated and include a link to the local file in your final response.
