# Defines install_omp for the scripts that put omp on a host.
#
# install_omp <version> replaces this host's omp with exactly that release;
# `omp update` can only take the newest one. The installer is the release's own
# copy, so nothing it runs is younger than the release. It checks the release
# signature and swaps the binary in only once the download is complete.
install_omp() {
  local installer
  installer="$(curl -fsSL --connect-timeout 10 --max-time 60 \
    "https://raw.githubusercontent.com/can1357/oh-my-pi/v$1/scripts/install.sh")" || return 1
  PI_INSTALL_DIR="$(dirname "$(command -v omp)")" sh -s -- --binary --ref "v$1" <<<"$installer"
}
