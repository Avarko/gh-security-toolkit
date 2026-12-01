# Dashboard Builder Action

Builds the React+Remix security dashboard SPA from the `dashboard/` sources bundled with the action version being run. It copies those sources to a temporary build directory; no additional toolkit checkout is needed.

## Usage

```yaml
- name: Build Dashboard
  uses: Avarko/gh-security-toolkit/actions/builder/dashboard@641fcb1e947bcecf262c7f3a7e1526fb8265edd1  # v2.2.1
  with:
    node-version: '24'  # Optional, defaults to 24
```

## Outputs

- **artifact-name**: `__gh_security_toolkit__security-dashboard-build` - Name of the uploaded artifact containing `dist/` static files

## Build Process

1. Setup Node.js (default: v24)
2. Install dependencies (`npm ci`)
3. Build Remix app in SPA mode (`npm run build`)
4. Upload `dist/` as artifact

## Integration

This action is called **before** the data builder in the main publisher workflow. The dashboard artifact is then merged with the `/data` directory by `GitHubPagesBuilder.java` to create the final GitHub Pages package.
