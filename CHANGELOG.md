# Changelog

## 0.1.0

- First release.
- **TLS inspection check**: connects to npm, PyPI, GitHub, Maven Central, Docker Hub, the VS Code Marketplace and Microsoft sign-in, and shows who signed each certificate and which product (Zscaler, Netskope, Cisco Umbrella, Palo Alto and others).
- **Corporate root certificate**: found automatically in the Windows certificate store, macOS keychains or Linux system bundle from the inspected chains, or chosen from a file or from the installed certificates. Builds a combined bundle of the public roots, the operating system store and the corporate root.
- **Tools**: status, exact preview, apply, undo and a real test for the operating system store, VS Code, Node.js, npm, pnpm, Yarn, Python, pip, uv, Poetry, conda, Git, Java, Docker, Azure CLI, AWS CLI, Google Cloud CLI, Databricks CLI, curl and wget.
- **Proxy**: shows every place a proxy is set and whether they agree, and sets one proxy for every tool.
- Never turns certificate checks off, and offers to turn them back on where they were turned off.
