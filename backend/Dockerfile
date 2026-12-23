# Node 22: required by the PDF text parser (see package.json engines)
FROM node:22

# Create app directory
WORKDIR /app

# Copy only package.json and lock file first
COPY package*.json ./

# Install dependencies
RUN npm install --production

# Copy the rest of the code
COPY . .

# Expose backend port (adjust if not 5000)
EXPOSE 5000

# Start the server
CMD ["npm", "start"]
