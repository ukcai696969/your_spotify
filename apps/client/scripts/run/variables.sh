#!/bin/sh
set -e

if [[ "$NODE_ENV" == "development" ]]
then
    # Modify the dev file
    VAR_PATH="/app/apps/client/public"
else
    # Modify the built file
    VAR_PATH="/app/apps/client/build"
fi

cp "$VAR_PATH/variables-template.js" "$VAR_PATH/variables.js"

if [[ -z "$API_ENDPOINT" ]]
then
    echo "API_ENDPOINT is not defined, web app won't work"
    exit 1
fi

echo "Setting API Endpoint to '$API_ENDPOINT'"
# Escape '&' because sed replacement treats it as the full match, and ';'
# because it is the sed delimiter used below. Slashes and colons in the
# endpoint need no escaping with this delimiter.
API_ENDPOINT_ESCAPED=$(printf '%s' "$API_ENDPOINT" | sed 's/[&;]/\\&/g')

# variables.js embeds the endpoint in a single-quoted JS string, so it needs
# JS escaping on top of the sed escaping: a raw "'" would terminate the
# string and a raw "\" would be eaten as a JS escape. First escape for JS
# ("\" -> "\\", "'" -> "\'"), then escape for the sed replacement below
# (every "\", plus '&' and ';'), which undoes exactly one layer.
API_ENDPOINT_JS=$(printf '%s' "$API_ENDPOINT" | sed -e 's/\\/\\\\/g' -e "s/'/\\\\'/g")
API_ENDPOINT_JS_ESCAPED=$(printf '%s' "$API_ENDPOINT_JS" | sed 's/[\\&;]/\\&/g')

# Replace the full assignment so it works whether variables.js contains the
# placeholder or a previously hardcoded endpoint (e.g. on container restart
# with a changed API_ENDPOINT, such as http -> https behind a reverse proxy).
sed -i "s;window.API_ENDPOINT = .*;window.API_ENDPOINT = '$API_ENDPOINT_JS_ESCAPED';g" "$VAR_PATH/variables.js"

# Cache-bust variables.js with a hash of its contents so browsers do not keep
# a stale API_ENDPOINT. Handles the __VARIABLES_HASH__ placeholder, a hash
# left by a previous container start, and a script tag with no query string.
VAR_HASH=$(sha256sum "$VAR_PATH/variables.js" | awk '{print $1}')
sed -i "s#variables\.js?v=[^\"]*#variables.js?v=${VAR_HASH}#g" "$VAR_PATH/index.html"
sed -i "s#variables\.js\"#variables.js?v=${VAR_HASH}\"#g" "$VAR_PATH/index.html"

# Editing meta image urls
sed -i "s;image\" content=\"\(.[^\"]*\);image\" content=\"$API_ENDPOINT_ESCAPED/static/your_spotify_1200.png;g" "$VAR_PATH/index.html"

# Restricting connect-src to API_ENDPOINT with a trailing /, or to * if hostname has an _
CSP_CONNECT_SRC=$API_ENDPOINT
if [[ "$CSP_CONNECT_SRC" == *_*.*.* ]]
then
    echo "It seems that your subdomain has an underscore in it, falling back to less strict CSP"
    CSP_CONNECT_SRC="*"
elif ! echo "$CSP_CONNECT_SRC" | grep -q "/$"
then
    CSP_CONNECT_SRC="$CSP_CONNECT_SRC/"
fi

# Escape '&' (full match in sed replacement) and '#' (the delimiter here)
CSP_CONNECT_SRC_ESCAPED=$(printf '%s' "$CSP_CONNECT_SRC" | sed 's/[&#]/\\&/g')
sed -i "s#connect-src \(.*\);#connect-src 'self' $CSP_CONNECT_SRC_ESCAPED;#g" "$VAR_PATH/index.html"

# Handling frame-ancestors preferences
SERVE_CONFIG_PATH="/app/apps/client/scripts/run/serve.json"

if [[ -z "$FRAME_ANCESTORS" ]]
then
    FRAME_ANCESTORS="'none'"
elif [[ "$FRAME_ANCESTORS" == "i-want-a-security-vulnerability-and-want-to-allow-all-frame-ancestors" ]]
then
    FRAME_ANCESTORS="*"
else
    FRAME_ANCESTORS=${FRAME_ANCESTORS//,/ }
fi

sed -i "s#frame-ancestors \(.*\);#frame-ancestors $FRAME_ANCESTORS;#g" "$SERVE_CONFIG_PATH"
