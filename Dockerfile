# Start the server by default, this can be overwritten at runtime
ENV PORT=8080
EXPOSE 8080
CMD [ "npm", "run", "start" ]
