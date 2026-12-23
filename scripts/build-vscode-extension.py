#!/usr/bin/env python3
"""Packs vscode-extension/ into the VSIX CodeIsland carries.

A VSIX is a zip with a manifest; writing it here keeps the app build free of
npm. Usage: build-vscode-extension.py OUTPUT_FOLDER
"""
import io
import json
import pathlib
import sys
import zipfile
from xml.sax.saxutils import escape, quoteattr

SOURCE = pathlib.Path(__file__).resolve().parent.parent / "vscode-extension"

CONTENT_TYPES = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension=".json" ContentType="application/json"/>
<Default Extension=".js" ContentType="application/javascript"/>
<Default Extension=".vsix" ContentType="application/zip"/>
<Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
"""


def manifest(package):
    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
<Metadata>
<Identity Language="en-US" Id={quoteattr(package["name"])} Version={quoteattr(package["version"])} Publisher={quoteattr(package["publisher"])}/>
<DisplayName>{escape(package["displayName"])}</DisplayName>
<Description>{escape(package["description"])}</Description>
<Properties>
<Property Id="Microsoft.VisualStudio.Code.Engine" Value={quoteattr(package["engines"]["vscode"])}/>
<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value={quoteattr(",".join(package["extensionKind"]))}/>
</Properties>
</Metadata>
<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
<Dependencies/>
<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets>
</PackageManifest>
"""


def vsix(half, extra=()):
    folder = SOURCE / half
    package = json.loads((folder / "package.json").read_text())
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", CONTENT_TYPES)
        archive.writestr("extension.vsixmanifest", manifest(package))
        for path in sorted(folder.iterdir()):
            if path.suffix in (".js", ".json"):
                archive.writestr(f"extension/{path.name}", path.read_bytes())
        for name, content in extra:
            archive.writestr(f"extension/{name}", content)
    return package["version"], data.getvalue()


def main():
    output = pathlib.Path(sys.argv[1])
    output.mkdir(parents=True, exist_ok=True)
    remote_version, remote = vsix("remote")
    version, local = vsix("local", [("remote.vsix", remote), ("remote-version", remote_version)])
    (output / "codeisland-tunnel.vsix").write_bytes(local)
    (output / "codeisland-tunnel.version").write_text(version)


if __name__ == "__main__":
    main()
