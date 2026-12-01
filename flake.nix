{
  description = "NixOS Update Checker - a GNOME Shell extension";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      # Supported platforms
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          # The UUID must match exactly what is in metadata.json
          uuid = "nixos-update-checker@adam-tj.github.com";
        in
        {
          default = pkgs.stdenv.mkDerivation {
            pname = "gnome-shell-extension-nixos-update-checker";
            version = "0.2.0"; # Keep in sync with "version-name" in metadata.json

            src = ./.;

            # glib provides glib-compile-schemas
            nativeBuildInputs = [ pkgs.glib ];

            dontConfigure = true;

            buildPhase = ''
              runHook preBuild
              # Compile the GSettings schemas
              glib-compile-schemas --strict schemas/
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall

              mkdir -p $out/share/gnome-shell/extensions/${uuid}

              # Copy all the required extension files into the package output
              cp -r extension.js prefs.js lock.js metadata.json schemas icons README.md LICENSE.md \
                $out/share/gnome-shell/extensions/${uuid}/
                
              runHook postInstall
            '';

            meta = with pkgs.lib; {
              description = "Shows whether your NixOS system is behind the latest channel revision.";
              homepage = "https://github.com/adam-tj/nixos-update-checker";
              license = licenses.gpl2Plus;
              platforms = platforms.linux;
            };
          };
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            # Development tools available when you run `nix develop`
            packages = with pkgs; [
              glib # For glib-compile-schemas
              gnumake # For running your Makefile
              zip # For building the release zip
            ];
          };
        }
      );
    };

}
