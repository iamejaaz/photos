#!/bin/bash
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src="$here/../../mobile/ios/App/App"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
mkdir -p Sources/Fixture
cat > Package.swift <<'SWIFT'
// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Fixture", platforms: [.macOS(.v13)],
    dependencies: [.package(url: "https://github.com/jedisct1/swift-sodium.git", exact: "0.12.0")],
    targets: [.executableTarget(name: "Fixture", dependencies: [.product(name: "Sodium", package: "swift-sodium")])])
SWIFT
{
    echo 'import AVFoundation
import Sodium
import CoreLocation
import ImageIO'
    sed -e 's/private let session: URLSession/private let session: FixtureSession/' \
        -e 's/^        session = PhotosTransport.makeSession(wifiOnly: wifiOnly)/        session = store.fixture/' "$src/BackupClient.swift"
    sed -n '/^enum VaultPhoto/,$p' "$src/BackupEngine.swift"
    cat "$here/ios-confirm.swift"
} > Sources/Fixture/Fixture.swift
swift run Fixture "$here/../../mobile/android/app/src/androidTest/resources/phs1-previews.json"
