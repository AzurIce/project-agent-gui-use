{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  unzip,
  jdk21,
  jdk25,
  androidSdk,
}:
let
  # 官方 EAP 构建有有效期；升级时同时更新版本和各平台校验值。
  version = "263.7084.0";
  sources = {
    x86_64-linux = {
      suffix = ".tar.gz";
      hash = "sha256-rgxLAeF6tzpKUienjqmebcvj5JlgAxWyJ1mk5M3dEd8=";
    };
    aarch64-linux = {
      suffix = "-aarch64.tar.gz";
      hash = "sha256-RQq3wdgOSBBqpCm0jLQibYLKEqiiQARHrgI4Z5R4DKw=";
    };
    aarch64-darwin = {
      suffix = "-aarch64.sit";
      hash = "sha256-tAO/ilS9RY47pnMc+KuzNAvgi0OcA1dt/AKxP682lLg=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "kotlin-lsp";
  inherit version;

  src = fetchurl {
    # JetBrains 的 macOS .sit 实际是 ZIP，使用 .zip 名称让 unpackPhase 识别。
    name = "kotlin-lsp-${version}${if stdenv.hostPlatform.isDarwin then ".zip" else ".tar.gz"}";
    url = "https://download.jetbrains.com/language-server/kotlin-server/${version}/kotlin-server-${version}${source.suffix}";
    inherit (source) hash;
  };

  nativeBuildInputs = [
    makeWrapper
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ]
  ++ lib.optionals stdenv.hostPlatform.isDarwin [ unzip ];

  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [ stdenv.cc.cc.lib ];

  # 服务器要求 Java 25；项目的 Gradle / Android 仍使用 devShell 中的 Java 21。
  postPatch = lib.optionalString stdenv.hostPlatform.isLinux ''
    rm -r jbr
    ln -s ${jdk25.home} jbr
  '';

  dontBuild = true;
  dontStrip = true;
  dontFixup = stdenv.hostPlatform.isDarwin;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/lib" "$out/bin"
    cp -a . "$out/lib/kotlin-lsp"
    makeWrapper "$out/lib/kotlin-lsp/bin/intellij-server" "$out/bin/kotlin-lsp" \
      --set JAVA_HOME ${jdk21.home} \
      --set ANDROID_HOME ${androidSdk}/libexec/android-sdk \
      --set ANDROID_SDK_ROOT ${androidSdk}/libexec/android-sdk

    runHook postInstall
  '';

  meta = {
    description = "Official Kotlin language server by JetBrains";
    homepage = "https://github.com/Kotlin/kotlin-lsp";
    license = lib.licenses.unfree;
    platforms = builtins.attrNames sources;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "kotlin-lsp";
  };
}
