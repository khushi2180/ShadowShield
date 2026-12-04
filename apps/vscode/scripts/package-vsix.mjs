import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDir = path.resolve(__dirname, '..');

const rawPkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const bundlePath = path.join(appDir, 'dist', 'extension.js');
if (!fs.existsSync(bundlePath)) {
  console.error(`Missing compiled bundle at ${bundlePath}. Run "pnpm build" first.`);
  process.exit(1);
}

const name = String(rawPkg.name || 'shadowshield-vscode');
const version = String(rawPkg.version || '2.0.0');
const publisher = String(rawPkg.publisher || 'shadowshield');
const displayName = String(rawPkg.displayName || 'ShadowShield — Controlled AI Workflow');
const description = String(rawPkg.description || '');
const engineVscode = String(rawPkg.engines?.vscode || '^1.90.0');

// Emit clean production-only package.json inside VSIX (zero devDependencies, zero dev scripts/paths)
const vsixPkg = {
  name,
  displayName,
  description,
  version,
  publisher,
  engines: { vscode: engineVscode },
  categories: rawPkg.categories ?? ['AI', 'Security'],
  main: './dist/extension.js',
  activationEvents: rawPkg.activationEvents ?? ['onStartupFinished'],
  contributes: rawPkg.contributes ?? {},
};

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;

const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${name}" Version="${version}" Publisher="${publisher}" />
    <DisplayName>${escapeXml(displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(description)}</Description>
    <Tags>security,dlp,ai,copilot</Tags>
    <Categories>AI,Security</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(engineVscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-vsix-'));
try {
  const extDir = path.join(stageRoot, 'extension');
  fs.mkdirSync(path.join(extDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(stageRoot, '[Content_Types].xml'), contentTypesXml);
  fs.writeFileSync(path.join(stageRoot, 'extension.vsixmanifest'), vsixManifest);
  fs.writeFileSync(path.join(extDir, 'package.json'), JSON.stringify(vsixPkg, null, 2) + '\n');
  fs.copyFileSync(bundlePath, path.join(extDir, 'dist', 'extension.js'));

  const outArg = process.argv[2];
  const outPath = outArg
    ? path.resolve(process.cwd(), outArg)
    : path.join(appDir, 'dist', `${name}-${version}.vsix`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.rmSync(outPath, { force: true });

  execFileSync('zip', ['-X', '-q', '-r', outPath, '[Content_Types].xml', 'extension.vsixmanifest', 'extension'], {
    cwd: stageRoot,
    stdio: 'inherit',
  });

  console.log(`Packaged VSIX cleanly: ${outPath}`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
