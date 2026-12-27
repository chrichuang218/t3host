#!/bin/sh
# T3 runs this file as the claude CLI of the Claude · Cage provider. Written by T3Host setup.
# The bridge must not see anything T3 or a login shell exports, such as NODE_OPTIONS, proxy
# settings or API keys, so it starts with only the variables named here.
exec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  ${HOME:+"HOME=$HOME"} ${USER:+"USER=$USER"} ${LOGNAME:+"LOGNAME=$LOGNAME"} ${TMPDIR:+"TMPDIR=$TMPDIR"} \
  ${LANG:+"LANG=$LANG"} ${LC_ALL:+"LC_ALL=$LC_ALL"} \
  ${T3CODE_THREAD_ID:+"T3CODE_THREAD_ID=$T3CODE_THREAD_ID"} \
  __T3HOST_NODE__ --no-warnings "${0%/*}/claude-bridge.cjs" "$@"
